import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  AssistantTurnStatus,
  AttemptStatus,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  EntityKind,
  GitReviewTarget,
  getGitReviewOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listGitReviewsOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  startGitReviewOp,
  stopGitReviewOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let projectId: string;
beforeEach(async () => {
  t = await createTestApp();
  const { repo, project } = await addProject(t, { files: { 'refund.ts': 'amount = 1\n' } });
  await writeFile(join(repo.path, 'refund.ts'), 'amount = 2\n');
  projectId = project.id;
  id = (await t.call(createConversationOp, {})).body.id;
});
afterEach(() => t.close());

const reviewer = { agent: OPENCODE_AGENT_NAME.code_reviewer };
const input = () => ({ id: projectId, target: { kind: GitReviewTarget.Worktree, main: true as const } });
const list = async () => (await t.call(listCollaborationsOp, { id })).body.items;
const reviewTool = (name: string, args: Record<string, unknown>) => script().callAppTool(name, args);

async function send(text: string) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect(
    (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
  ).toBe(200);
  await idle;
}

async function requestReview() {
  t.fake.enqueue(reviewTool('gitReviews_start', input()));
  await send('审查当前主目录的变更');
  const pending = (await t.call(listConfirmationsOp, { id })).body.items.find(
    (item) => item.status === AssistantConfirmationStatus.Pending,
  );
  if (!pending || pending.operationId !== startGitReviewOp.id) throw new Error('Missing review approval');
  expect(await list()).toEqual([]);
  return pending.id;
}

it('审批请求和取消不计作专员。确认后跟随审查本身，主会话结束不停止审查', async () => {
  expect((await t.call(cancelAssistantCallOp, { id: await requestReview() })).status).toBe(200);
  await t.fake.settled();
  expect(await list()).toEqual([]);
  const pending = await requestReview();
  t.fake.enqueue(script().hang(), reviewer);
  expect((await t.call(confirmAssistantCallOp, { id: pending })).body.result).toMatchObject({ ok: true });
  const [review] = (await t.call(listGitReviewsOp, { id: projectId })).body.items;
  if (!review) throw new Error('Expected a running review');
  const ref = t.app.services.assistant
    .history(id)
    .entries.find((e) => e.kind === TranscriptEntryKind.EntityRef && e.data.kind === EntityKind.GitReview);
  expect(ref).toMatchObject({ operationId: startGitReviewOp.id, data: { id: review.id } });
  expect(await list()).toMatchObject([
    { kind: 'specialist', id: review.id, conversationId: id, seq: ref?.seq, status: AssistantTurnStatus.Running },
  ]);
  expect((await t.call(stopGitReviewOp, { reviewId: review.id })).body.status).toBe(AttemptStatus.Aborted);
  await t.fake.settled();
  expect(await list()).toMatchObject([{ id: review.id, status: AssistantTurnStatus.Aborted }]);
});

it('审批成功后审查失败，专员只显示真实失败状态和错误码，不暴露诊断正文', async () => {
  const pending = await requestReview();
  t.fake.enqueue(script().error('APIError', 'private-provider-detail'), reviewer);
  expect((await t.call(confirmAssistantCallOp, { id: pending })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [review] = (await t.call(listGitReviewsOp, { id: projectId })).body.items;
  expect(review?.status).toBe(AttemptStatus.Failed);
  const work = await list();
  expect(work).toMatchObject([{ id: review?.id, status: AssistantTurnStatus.Failed, problem: review?.error?.code }]);
  expect(JSON.stringify(work)).not.toContain('private-provider-detail');
});

it('页面发起和读取已有报告不计入，助手生成的报告跨页和重启后仍按真实审查 ID 定位', async () => {
  const report = () =>
    script().callTool(McpToolName.SubmitFindings, { summary: '报告内容不进入协作摘要', findings: [] });
  t.fake.enqueue(report(), reviewer);
  const page = await t.call(startGitReviewOp, input());
  expect(page.status).toBe(201);
  await t.fake.settled();
  t.fake.enqueue(reviewTool('gitReviews_get', { reviewId: page.body.id }));
  await send('打开刚才的报告');
  expect(await list()).toEqual([]);

  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(reviewTool('gitReviews_start', input()));
  t.fake.enqueue(report(), reviewer);
  await send('重新审查主目录的变更');
  await t.fake.settled();
  const [item] = await list();
  if (!item) throw new Error('Missing review specialist');
  expect(item.id).not.toBe(page.body.id);
  const review = (await t.call(getGitReviewOp, { reviewId: item.id })).body;
  expect(review).toMatchObject({ status: AttemptStatus.Succeeded, summary: '报告内容不进入协作摘要' });
  expect(item).toMatchObject({
    kind: 'specialist',
    status: AssistantTurnStatus.Completed,
    updatedAt: review.finishedAt,
  });
  expect(item.title).toContain(review.label);
  expect(JSON.stringify(item)).not.toContain(review.summary);
  t.fake.enqueue(reviewTool('gitReviews_get', { reviewId: item.id }));
  await send('只读取本次审查的结果');
  for (let i = 0; i < 9; i++) await send(`单独的下一轮 ${i}`);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir });
  expect((await t.call(listCollaborationsOp, { id, query: 'Git' })).body.items).toEqual([item]);
  expect(await list()).toEqual([item]);
  const other = (await t.call(createConversationOp, {})).body.id;
  expect((await t.call(listCollaborationsOp, { id: other })).body.items).toEqual([]);
});
