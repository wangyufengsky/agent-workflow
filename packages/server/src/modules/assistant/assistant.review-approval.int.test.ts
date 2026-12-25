import {
  AssistantConfirmationStatus,
  AssistantPage,
  AttemptStatus,
  confirmAssistantCallOp,
  createConversationOp,
  DiffSide,
  ErrorCode,
  GitReviewEvidenceState,
  GitReviewTarget,
  getGitReviewOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listGitReviewsOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  readGitReviewEvidenceOp,
  releaseDevelopmentWorkspaceOp,
  sendAssistantMessageOp,
  startGitReviewOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';

async function requestReview(t: TestApp, id: string, workspaceId: string, text: string) {
  const target = { kind: GitReviewTarget.Worktree, workspaceId };
  t.fake.enqueue(script().callDeferredTool('gitReviews_start', { target }));
  const context = { page: AssistantPage.Home, params: {} };
  expect((await t.call(sendAssistantMessageOp, { id, text, context })).status).toBe(200);
  await t.fake.settled();
  const cards = (await t.call(listConfirmationsOp, { id })).body.items;
  const pending = cards.filter((card) => card.status === AssistantConfirmationStatus.Pending);
  expect(pending).toMatchObject([{ operationId: startGitReviewOp.id, input: { target } }]);
  const [card] = pending;
  if (!card) throw new Error('Missing review confirmation');
  return card;
}

it('T05 WA 换分支后旧卡失效，同一项目会话重新批准 WB，释放后只保留 WB 的历史证据', async () => {
  const t = await createTestApp();
  try {
    const { project, main, a, b } = await threeCheckouts(t);
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const reviews = async () => (await t.call(listGitReviewsOp, { id: projectId })).body.items;
    const reviewer = { agent: OPENCODE_AGENT_NAME.code_reviewer };
    const specialists = () => t.fake.sessions.filter((s) => s.agent === reviewer.agent);

    const old = await requestReview(t, id, a.workspace.id, '只审查第一个工作区的未提交改动。');
    expect(old.gitTarget).toMatchObject({
      projectId,
      workspaceId: a.workspace.id,
      branch: a.initial.branch,
      head: a.initial.head,
    });
    // HEAD 和未提交内容完全相同，单独改变分支也应让这张卡失效。
    await a.git('switch', '-c', 'wa-changed');
    expect((await t.call(confirmAssistantCallOp, { id: old.id })).body.result).toMatchObject({
      ok: false,
      error: { code: ErrorCode.AssistantWorkspaceUnavailable },
    });
    await t.fake.settled();
    expect(await reviews()).toEqual([]);
    expect(specialists()).toEqual([]);
    expect((await t.call(listCollaborationsOp, { id })).body.items).toEqual([]);

    const fresh = await requestReview(t, id, b.workspace.id, '改审第二个工作区，只用它当前的差异。');
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.gitTarget).toMatchObject({
      projectId,
      workspaceId: b.workspace.id,
      branch: b.initial.branch,
      head: b.initial.head,
    });
    expect((await t.call(confirmAssistantCallOp, { id: old.id })).status).toBe(409);
    expect(await reviews()).toEqual([]);
    expect(specialists()).toEqual([]);
    const summary = '核对第二个工作区的退款改动';
    t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary, findings: [] }), reviewer);
    const { result } = (await t.call(confirmAssistantCallOp, { id: fresh.id })).body;
    if (!result?.ok) throw new Error('Expected the new review to start');
    const { id: reviewId } = startGitReviewOp.output.parse(result.output);
    await t.fake.settled();
    expect(specialists()).toMatchObject([{ directory: b.directory }]);
    expect((await t.call(listCollaborationsOp, { id })).body.items).toMatchObject([{ id: reviewId }]);
    const scope = {
      id: reviewId,
      projectId,
      workspaceId: b.workspace.id,
      label: b.initial.branch,
      from: b.initial.head,
      status: AttemptStatus.Succeeded,
      summary,
    };
    const detail = async () => (await t.call(getGitReviewOp, { reviewId })).body;
    const evidence = async (side: DiffSide) =>
      (await t.call(readGitReviewEvidenceOp, { reviewId, path: 'marker.txt', side })).body;
    const report = await detail();
    expect(report).toMatchObject({ ...scope, worktreeAvailable: true, worktreeChanged: false });
    expect(report.files.map((f) => f.path).sort()).toEqual(['WB_ONLY.txt', 'index.txt', 'marker.txt']);
    expect(await evidence(DiffSide.New)).toMatchObject({
      state: GitReviewEvidenceState.Available,
      content: 'WB_DIRTY\n',
      patch: { diff: expect.stringContaining('-WB_COMMIT') },
    });
    expect(await b.snapshot()).toEqual(b.initial);

    await b.git('add', '-A');
    await b.git('commit', '-qm', 'Finish WB');
    expect((await t.call(releaseDevelopmentWorkspaceOp, { id: b.workspace.id })).status).toBe(204);
    expect(await detail()).toMatchObject({ ...scope, worktreeAvailable: false });
    expect(await evidence(DiffSide.New)).toMatchObject({
      state: GitReviewEvidenceState.Unavailable,
      content: null,
      patch: null,
    });
    expect(await evidence(DiffSide.Old)).toMatchObject({ content: 'WB_COMMIT\n', patch: null });
    expect((await t.call(confirmAssistantCallOp, { id: fresh.id })).status).toBe(409);
    expect(await reviews()).toMatchObject([scope]);
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual({ ...a.initial, branch: 'wa-changed' });
  } finally {
    await t.close();
  }
});
