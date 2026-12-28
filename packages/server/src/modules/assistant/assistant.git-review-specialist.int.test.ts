import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  AssistantTurnStatus,
  AttemptStatus,
  abortAttemptOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentWorkspaceKind,
  EntityKind,
  ErrorCode,
  GitFindingStatus,
  GitReviewTarget,
  getGitReviewOp,
  getProjectOp,
  InboxKind,
  listCollaborationsOp,
  listConfirmationsOp,
  listGitReviewsOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  setGitReviewPermissionModeOp,
  startDebugAttemptOp,
  startGitReviewOp,
  stopGitReviewOp,
  TranscriptEntryKind,
  updateGitFindingStatusOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, inboxOpens } from '../../../test/helpers/tasks.ts';
import { OpencodeEventType } from '../opencode/index.ts';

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
const reviewTool = (name: string, args: Record<string, unknown>) => script().callDeferredTool(name, args);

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

it('确认启动后审查异步结束，原会话不用追问就收到一次结论。处置问题不再次唤醒', async () => {
  const pending = await requestReview();
  const session = t.fake.sessions.find((s) => s.agent === OPENCODE_ASSISTANT_AGENT);
  if (!session) throw new Error('Missing requesting conversation');
  const paused = Promise.withResolvers<void>();
  const off = t.fake.subscribe((e) => {
    if (e.type === OpencodeEventType.Retry) paused.resolve();
  });
  const summary = '新金额与约定不符';
  const finding = {
    severity: 'major',
    category: 'correctness',
    path: 'refund.ts',
    line: 1,
    title: '退款金额不一致',
    description: '核对业务约定。',
  };
  t.fake.enqueue(
    script()
      .retry('准备核对')
      .callTool(McpToolName.SubmitFindings, { summary, findings: [finding] }),
    reviewer,
  );
  t.fake.enqueue(script().text('已开始审查。'), { agent: OPENCODE_ASSISTANT_AGENT });
  const result = (await t.call(confirmAssistantCallOp, { id: pending })).body.result;
  if (!result?.ok) throw new Error('Missing review');
  const review = startGitReviewOp.output.parse(result.output);
  await paused.promise;
  off();
  const reply = '审查已结束，请核对退款金额。';
  t.fake.enqueue(script().text(reply), { agent: OPENCODE_ASSISTANT_AGENT });
  t.fake.recoverModel();
  await t.fake.settled();
  const finished = (await t.call(getGitReviewOp, { reviewId: review.id })).body;
  expect(finished.status).toBe(AttemptStatus.Succeeded);
  const returns = () => t.fake.prompts.filter((p) => p.text.includes(summary));
  expect(returns()).toHaveLength(1);
  expect(returns()[0]?.sessionId).toBe(session.id);
  for (const text of [`/git/reviews/${review.id}`, finding.title, finding.path, finding.severity]) {
    expect(returns()[0]?.text).toContain(text);
  }
  expect(t.app.services.assistant.history(id).entries).toContainEqual(
    expect.objectContaining({ kind: TranscriptEntryKind.Text, data: expect.objectContaining({ text: reply }) }),
  );
  const [item] = finished.findings;
  if (!item) throw new Error('Missing finding');
  expect(
    (
      await t.call(updateGitFindingStatusOp, {
        reviewId: review.id,
        findingId: item.id,
        status: GitFindingStatus.Accepted,
      })
    ).status,
  ).toBe(200);
  await t.fake.settled();
  expect(returns()).toHaveLength(1);
});

it('原会话仍在处理时，审查结论等到本轮结束才送达', async () => {
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  const paused = Promise.withResolvers<void>();
  const off = t.fake.subscribe((e) => {
    if (e.type === OpencodeEventType.Retry) paused.resolve();
  });
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    (d) => d.attempt.status === AttemptStatus.Succeeded,
  );
  const summary = '忙碌期间审查完成';
  const assistant = { agent: OPENCODE_ASSISTANT_AGENT };
  t.fake.enqueue(reviewTool('gitReviews_start', input()).retry('继续处理原请求'), assistant);
  t.fake.enqueue(
    script()
      .requestPermission('bash', ['cksum refund.ts'])
      .callTool(McpToolName.SubmitFindings, { summary, findings: [] }),
    reviewer,
  );
  t.fake.enqueue(script().text('审查没有发现问题。'), assistant);
  const sent = send('审查主目录并继续处理');
  await Promise.all([paused.promise, ended]);
  off();
  const returns = () => t.fake.prompts.filter((p) => p.text.includes(summary));
  expect(returns()).toHaveLength(0);
  t.fake.recoverModel();
  await sent;
  await t.fake.settled();
  expect(returns()).toHaveLength(1);
  expect(t.fake.permissionReplies.map((r) => r.reply)).toEqual(['once']);
});

it.each(['排队中', '创建原生会话时', '同步调低审查权限'])('启动前按原对话和审查的最新档位复核：%s', async (change) => {
  const pending = await requestReview();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const directory = (await t.call(getProjectOp, { id: projectId })).body.repoPath;
  t.fake.enqueue(script().hang());
  const occupied = await t.call(startDebugAttemptOp, { directory, requirement: '占用唯一名额' });
  const mode = (permissionMode: PermissionMode) => t.call(setConversationPermissionModeOp, { id, permissionMode });
  expect((await mode(PermissionMode.Full)).status).toBe(200);
  const result = (await t.call(confirmAssistantCallOp, { id: pending })).body.result;
  if (!result?.ok) throw new Error('Missing queued review');
  const review = startGitReviewOp.output.parse(result.output);
  expect(review).toMatchObject({ status: AttemptStatus.Queued, permissionMode: PermissionMode.Full });
  if (change === '创建原生会话时') {
    const create = t.fake.createSession.bind(t.fake);
    vi.spyOn(t.fake, 'createSession').mockImplementation(async (input) => {
      const session = await create(input);
      if (input.agent === reviewer.agent) expect((await mode(PermissionMode.Ask)).status).toBe(200);
      return session;
    });
  } else {
    expect((await mode(PermissionMode.Ask)).status).toBe(200);
    if (change === '同步调低审查权限')
      expect(
        (await t.call(setGitReviewPermissionModeOp, { reviewId: review.id, permissionMode: PermissionMode.Ask }))
          .status,
      ).toBe(200);
  }
  const finished = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) =>
      attempt.id === review.attemptId &&
      (attempt.status === AttemptStatus.Failed || attempt.status === AttemptStatus.Succeeded),
  );
  t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary: '核对完成', findings: [] }), reviewer);
  await t.call(abortAttemptOp, { id: occupied.body.id });
  const { attempt } = await finished;
  await t.fake.settled();
  if (change === '同步调低审查权限') {
    expect(attempt.status).toBe(AttemptStatus.Succeeded);
  } else {
    expect(attempt.error?.code).toBe(ErrorCode.McpToolNotAllowed);
    const session = t.fake.sessions.find((s) => s.agent === reviewer.agent);
    expect(Boolean(session)).toBe(change === '创建原生会话时');
    expect(t.fake.prompts.some((p) => p.sessionId === session?.id)).toBe(false);
  }
});

it('审批请求和取消不计作专员。确认后跟随审查本身，主会话结束不停止审查', async () => {
  expect((await t.call(cancelAssistantCallOp, { id: await requestReview() })).status).toBe(200);
  await t.fake.settled();
  expect(await list()).toEqual([]);
  const pending = await requestReview();
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Assisted });
  const opened = inboxOpens(t, InboxKind.Permission);
  t.fake.enqueue(script().requestPermission('bash', ['cksum README.md']).hang(), reviewer);
  expect((await t.call(confirmAssistantCallOp, { id: pending })).body.result).toMatchObject({ ok: true });
  const { item } = await opened;
  const [review] = (await t.call(listGitReviewsOp, { id: projectId })).body.items;
  if (!review) throw new Error('Expected a running review');
  expect(review).toMatchObject({ permissionMode: PermissionMode.Assisted });
  const ref = t.app.services.assistant
    .history(id)
    .entries.find((e) => e.kind === TranscriptEntryKind.EntityRef && e.data.kind === EntityKind.GitReview);
  expect(ref).toMatchObject({ operationId: startGitReviewOp.id, data: { id: review.id } });
  expect(await list()).toMatchObject([
    {
      kind: EntityKind.GitReview,
      id: review.id,
      conversationId: id,
      seq: t.app.services.assistant.history(id).entries.findLast((e) => e.kind === TranscriptEntryKind.UserMessage)
        ?.seq,
      processSeq: ref?.seq,
      attemptId: item.attemptId,
      inboxIds: [item.id],
      status: AssistantTurnStatus.Running,
    },
  ]);
  expect((await t.call(stopGitReviewOp, { reviewId: review.id })).body.status).toBe(AttemptStatus.Aborted);
  await t.fake.settled();
  expect(await list()).toMatchObject([{ id: review.id, status: AssistantTurnStatus.Aborted, inboxIds: [] }]);
  expect(
    t.fake.prompts.filter(
      (p) => p.text.includes(`/git/reviews/${review.id}`) && p.text.includes(AttemptStatus.Aborted),
    ),
  ).toHaveLength(1);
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
  const failure = t.fake.prompts.find((p) => p.text.includes(`/git/reviews/${review?.id}`));
  expect(failure?.text).toContain(AttemptStatus.Failed);
  expect(failure?.text).not.toContain('private-provider-detail');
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
  expect(t.fake.prompts.some((p) => p.text.includes(`/git/reviews/${page.body.id}`))).toBe(false);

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
    kind: EntityKind.GitReview,
    status: AssistantTurnStatus.Completed,
    updatedAt: review.finishedAt,
  });
  expect(item.title).toContain(review.label);
  expect(JSON.stringify(item)).not.toContain(review.summary);
  expect(t.fake.prompts.filter((p) => p.text.includes(`/git/reviews/${item.id}`))).toHaveLength(1);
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

it('助手指定隔离工作区时专员沿用该分支，主目录没有被补入历史', async () => {
  const created = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Isolated,
    branch: 'isolated-redemption',
  });
  const workspace = created.body.workspace;
  if (!workspace) throw new Error('Missing isolated workspace');
  await writeFile(join(workspace.directory, 'refund.ts'), 'isolated-refund = 3\n');
  t.fake.enqueue(
    reviewTool('gitReviews_start', {
      id: projectId,
      target: { kind: GitReviewTarget.Worktree, workspaceId: workspace.id },
    }),
  );
  await send('只审查退款隔离工作区');
  const [pending] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!pending) throw new Error('Missing review approval');
  expect(await list()).toEqual([]);
  t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary: '隔离退款审查', findings: [] }), reviewer);
  expect((await t.call(confirmAssistantCallOp, { id: pending.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [item] = await list();
  if (!item) throw new Error('Missing isolated specialist');
  const review = (await t.call(getGitReviewOp, { reviewId: item.id })).body;
  expect(review).toMatchObject({ workspaceId: workspace.id, status: AttemptStatus.Succeeded, summary: '隔离退款审查' });
  expect(item.title).toContain('isolated-redemption');
  expect(item.title).not.toContain(workspace.directory);
  expect(t.fake.sessions.find((s) => s.agent === reviewer.agent)?.directory).toBe(workspace.directory);
  const returns = t.fake.prompts.filter((p) => p.text.includes('隔离退款审查'));
  expect(returns).toHaveLength(1);
  expect(returns[0]?.sessionId).toBe(t.fake.sessions.find((s) => s.agent === OPENCODE_ASSISTANT_AGENT)?.id);
  expect((await t.call(listCollaborationsOp, { id: created.body.id })).body.items).toEqual([]);
});
