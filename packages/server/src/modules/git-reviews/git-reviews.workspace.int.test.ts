import { cp, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AttemptStatus,
  abortAttemptOp,
  DevelopmentWorkspaceKind,
  DiffSide,
  ErrorCode,
  exportGitReviewOp,
  GitReviewEvidenceState,
  getGitReviewOp,
  getModelSlotsOp,
  listGitReviewsOp,
  MCP_SESSION_ARG,
  McpToolName,
  openDevelopmentConversationOp,
  readGitReviewEvidenceOp,
  releaseDevelopmentWorkspaceOp,
  ServerEventType,
  startDebugAttemptOp,
  startGitReviewOp,
  stopGitReviewOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const reviewer = { agent: 'aw-code-reviewer' };
const source = 'src/amount.ts';

it('写入审查来源失败，回滚尝试与排队占位，不启动专员', async () => {
  const { project, repo } = await addProject(t);
  await writeFile(join(repo.path, 'README.md'), 'main\n');
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  t.fake.enqueue(script().hang());
  const occupied = await t.call(startDebugAttemptOp, { directory: repo.path, requirement: 'Hold the model slot' });
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.exec("CREATE TRIGGER fail_review BEFORE INSERT ON git_reviews BEGIN SELECT RAISE(ABORT, 'Cannot insert'); END");
  const failed = await t.call(startGitReviewOp, { id: project.id, target: { kind: 'worktree', main: true } });
  expect(failed.status).toBe(500);
  expect(db.prepare("SELECT id FROM attempts WHERE kind = 'git_review'").all()).toEqual([]);
  expect((await t.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 1, queued: 0 });
  await t.call(abortAttemptOp, { id: occupied.body.id });
  expect(t.fake.sessions.map(({ agent }) => agent)).not.toContain(reviewer.agent);
});

it('审查时目录被换成指向工作树外的链接，提交问题不能用外部文件核对行号', async () => {
  const { project, repo } = await addProject(t, { files: { [source]: 'base\n' } });
  await writeFile(join(repo.path, source), 'worktree\n');
  t.fake.enqueue(script().hang(), reviewer);
  const started = await t.call(startGitReviewOp, { id: project.id, target: { kind: 'worktree', main: true } });
  expect(started.status).toBe(201);
  await rename(join(repo.path, 'src'), join(repo.path, 'original'));
  await writeFile(join(t.dataDir, 'amount.ts'), 'external\ntext\n');
  await symlink(t.dataDir, join(repo.path, 'src'), 'junction');
  const mcp = await connectMcp(t.mcpUrl, t.app.mcpToken);
  try {
    const result = await callTool(mcp, McpToolName.SubmitFindings, {
      [MCP_SESSION_ARG]: t.app.services.attempts.get(started.body.attemptId).opencodeSessionId,
      summary: '外部文件',
      findings: [{ severity: 'minor', category: 'tests', path: source, line: 2, title: '引用', description: '越界' }],
    });
    expect(result).toMatchObject({ isError: true, body: { code: ErrorCode.GitReviewFindingsInvalid } });
  } finally {
    await mcp.close();
  }
});

async function isolated(projectId: string, branch: string) {
  const created = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Isolated,
    branch,
  });
  const workspace = created.body.workspace;
  if (!workspace) throw new Error('Expected a managed worktree');
  return workspace;
}

it('同一项目的三个工作树从各自的提交开始，WB 审查、专员、取证、导出和重启后复查始终核对 WB', async () => {
  const { repo, project } = await addProject(t, { files: { [source]: 'base\n' } });
  const id = project.id;
  const wa = await isolated(id, 'wa-refund');
  const wb = await isolated(id, 'wb-refund');
  const roots = [repo.path, wa.directory, wb.directory];
  const content = 'WB\nrefund\namount = 1.23\n';
  for (const [i, dir] of roots.entries()) {
    const mark = ['MAIN', 'WA', 'WB'][i];
    await writeFile(join(dir, source), `${mark}_COMMIT\n`);
    await repo.git('-C', dir, 'commit', '-am', `Baseline ${mark}`);
    await writeFile(join(dir, source), `${mark}_INDEX\n`);
    await repo.git('-C', dir, 'add', source);
    await writeFile(join(dir, source), dir === wb.directory ? content : `${mark}_DIRTY\n`);
    await writeFile(join(dir, `${mark}_ONLY.txt`), 'untracked\n');
  }
  const snapshot = async () =>
    Promise.all(
      roots.map(async (dir) => ({
        branch: await repo.git('-C', dir, 'branch', '--show-current'),
        head: await repo.git('-C', dir, 'rev-parse', 'HEAD'),
        index: await repo.git('-C', dir, 'show', `:${source}`),
        file: await readFile(join(dir, source), 'utf8'),
        changes: await repo.git('-C', dir, 'status', '--porcelain'),
      })),
    );
  const before = await snapshot();
  t.fake.enqueue(
    script().callTool(McpToolName.SubmitFindings, {
      summary: `退款精度 ${wb.directory}`,
      findings: [
        { severity: 'major', category: 'correctness', path: source, line: 3, title: '精度', description: '核对金额' },
      ],
      impacts: [
        {
          id: 'refund',
          targetKind: 'file',
          classification: 'direct',
          evidenceClass: 'static',
          title: '退款',
          reason: '核对金额',
          evidencePath: source,
          lineStart: 3,
          lineEnd: 3,
          suggestedChecks: ['检查精度'],
        },
      ],
    }),
    reviewer,
  );
  const target = { kind: 'worktree', workspaceId: wb.id } as const;
  const started = await t.call(startGitReviewOp, { id, target });
  expect(started.status).toBe(201);
  const reviewId = started.body.id;
  await t.fake.settled();
  expect(t.fake.sessions).toMatchObject([{ ...reviewer, directory: wb.directory }]);
  expect(t.fake.prompts.at(-1)?.text).toContain('WB_ONLY.txt');
  expect(t.fake.prompts.at(-1)?.text).not.toContain('main worktree');
  expect(await snapshot()).toEqual(before);

  const detail = async () => (await t.call(getGitReviewOp, { reviewId })).body;
  const evidence = async (side: DiffSide) =>
    (await t.call(readGitReviewEvidenceOp, { reviewId, path: source, side })).body;
  const scope = { workspaceId: wb.id, workspaceKind: wb.kind, label: wb.branch, from: before[2]?.head, to: null };
  expect(await detail()).toMatchObject({
    ...scope,
    status: AttemptStatus.Succeeded,
    worktreeAvailable: true,
    worktreeChanged: false,
    files: [{ path: source }, { path: 'WB_ONLY.txt' }],
  });
  expect((await t.call(listGitReviewsOp, { id })).body.items).toMatchObject([scope]);
  expect(await evidence(DiffSide.New)).toMatchObject({
    content,
    patch: { diff: expect.stringContaining('-WB_COMMIT') },
  });
  // 没有发现问题的文件也属于本次审查的证据范围，不能借机查看清单外的同名路径。
  const listed = (path: string) => t.call(readGitReviewEvidenceOp, { reviewId, path, side: DiffSide.New });
  expect((await listed('WB_ONLY.txt')).body).toMatchObject({
    content: 'untracked\n',
    patch: { diff: expect.stringContaining('+untracked') },
  });
  expect((await listed('WA_ONLY.txt')).status).toBe(404);
  const protectedTarget = join(wb.directory, 'docs', 'design');
  expect((await t.call(exportGitReviewOp, { reviewId, targetDir: protectedTarget })).status).toBe(400);
  await writeFile(join(repo.path, source), 'Other change\n');
  await t.close();
  t = await createTestApp({ dataDir: t.dataDir });
  expect(await detail()).toMatchObject({ ...scope, worktreeChanged: false });
  await repo.git('-C', wb.directory, 'switch', '-c', 'wb-other');
  expect(await detail()).toMatchObject({ ...scope, worktreeAvailable: false });
  expect(await evidence(DiffSide.New)).toMatchObject({ state: GitReviewEvidenceState.Unavailable });
  await repo.git('-C', wb.directory, 'switch', 'wb-refund');
  await writeFile(join(wb.directory, source), 'WB\nrefund\namount = 2.34\n');
  expect((await detail()).worktreeChanged).toBe(true);
  expect(await evidence(DiffSide.New)).toMatchObject({
    state: GitReviewEvidenceState.Changed,
    content: null,
    patch: null,
  });

  await repo.git('-C', wb.directory, 'add', '-A');
  await repo.git('-C', wb.directory, 'commit', '-m', 'Complete the work');
  expect(await detail()).toMatchObject({ worktreeChanged: true, worktreeAvailable: true });
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: wb.id })).status).toBe(204);
  const old = await detail();
  expect(old).toMatchObject({ ...scope, worktreeAvailable: false, status: AttemptStatus.Succeeded });
  expect(old.worktreeChanged).toBeUndefined();
  expect(await evidence(DiffSide.New)).toMatchObject({
    state: GitReviewEvidenceState.Unavailable,
    content: null,
    patch: null,
  });
  expect(await evidence(DiffSide.Old)).toMatchObject({ content: 'WB_COMMIT\n', patch: null });
  expect((await t.call(startGitReviewOp, { id, target })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  expect((await t.call(listGitReviewsOp, { id })).body.items).toHaveLength(1);
  const staleTarget = await t.call(exportGitReviewOp, { reviewId, targetDir: join(wb.directory, 'report') });
  expect(staleTarget.status).toBe(400);
  const exported = await t.call(exportGitReviewOp, { reviewId, targetDir: join(t.dataDir, 'report') });
  expect(exported.status).toBe(200);
  const html = await readFile(exported.body.path, 'utf8');
  expect(html).toContain('wb-refund');
  expect(html).toContain(wb.id);
  expect(html).not.toContain(wb.directory);
});

it('不静默删除错拼或冲突的工作区参数，拒绝跨项目的目录且不创建审查', async () => {
  const { project, repo } = await addProject(t);
  const id = project.id;
  const wb = await isolated(id, 'wb');
  await writeFile(join(repo.path, 'README.md'), 'MAIN\n');
  const request = (payload: Record<string, unknown>) =>
    t.request({ method: 'POST', url: `/projects/${id}/git/reviews`, payload });
  expect((await request({ workspaceId: wb.id, target: { kind: 'worktree' } })).statusCode).toBe(400);
  for (const target of [
    { kind: 'worktree', workspaceID: wb.id },
    { kind: 'worktree', workspaceId: wb.id, main: true },
    { kind: 'worktree', workspaceId: '' },
    { kind: 'worktree', main: false },
    { kind: 'commit', sha: 'HEAD', workspaceId: wb.id },
    { kind: 'branch', branch: 'wb', workspaceId: wb.id },
    { kind: 'range', from: 'main', to: 'wb', workspaceId: wb.id },
    { kind: 'compare', from: 'main', to: 'wb', workspaceId: wb.id },
  ]) {
    const res = await request({ target });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe(ErrorCode.ValidationFailed);
  }
  const other = await addProject(t);
  await writeFile(join(other.repo.path, 'README.md'), 'OTHER\n');
  const foreign = await t.call(startGitReviewOp, {
    id: other.project.id,
    target: { kind: 'worktree', workspaceId: wb.id },
  });
  expect(foreign.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect(t.fake.sessions).toEqual([]);
  expect((await t.call(listGitReviewsOp, { id })).body.items).toEqual([]);
});

it('运行中的只读审查占用原工作区，停止后允许释放', async () => {
  const { project, repo } = await addProject(t);
  const id = project.id;
  const wb = await isolated(id, 'wb');
  await writeFile(join(wb.directory, 'README.md'), 'WB\n');
  t.fake.enqueue(script().hang(), reviewer);
  const started = await t.call(startGitReviewOp, { id, target: { kind: 'worktree', workspaceId: wb.id } });
  expect(started.status).toBe(201);
  // 外部编辑撤回本次修改，目录已干净但审查尚未停止。
  await repo.git('-C', wb.directory, 'restore', 'README.md');
  const release = () => t.call(releaseDevelopmentWorkspaceOp, { id: wb.id });
  expect((await release()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  expect((await t.call(stopGitReviewOp, { reviewId: started.body.id })).body.status).toBe(AttemptStatus.Aborted);
  expect((await release()).status).toBe(204);
});

it('单槽排队中撤销信任，出队后不启动专员，不占用下一次模型请求', async () => {
  const { project, repo } = await addProject(t, { files: { 'opencode.json': '{}' } });
  const id = project.id;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const trust = (trusted: boolean) => t.call(trustDevelopmentProjectOp, { projectId: id, trusted });
  expect((await trust(true)).status).toBe(204);
  const wb = await isolated(id, 'wb');
  await writeFile(join(wb.directory, 'README.md'), 'WB\n');
  t.fake.enqueue(script().hang());
  const occupied = await t.call(startDebugAttemptOp, { directory: repo.path, requirement: 'Hold the model slot' });
  const { body: review } = await t.call(startGitReviewOp, { id, target: { kind: 'worktree', workspaceId: wb.id } });
  expect(review.status).toBe(AttemptStatus.Queued);
  await repo.git('-C', wb.directory, 'restore', 'README.md');
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: wb.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceBusy },
  });
  expect((await trust(false)).status).toBe(204);
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.id === review.attemptId && attempt.status === AttemptStatus.Failed,
  );
  await t.call(abortAttemptOp, { id: occupied.body.id });
  expect((await ended).attempt.error?.code).toBe(ErrorCode.AssistantWorkspaceUnavailable);
  expect((await t.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 0, queued: 0 });
  expect(t.fake.sessions.map((session) => session.agent)).not.toContain(reviewer.agent);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: wb.id })).status).toBe(204);
});

it.each(['撤销项目授权', '同路径替换工作树'])('原生会话创建期间%s，在首条审查提示前终止并释放名额', async (change) => {
  const { project } = await addProject(t, { files: { 'opencode.json': '{}' } });
  const id = project.id;
  const trust = (trusted: boolean) => t.call(trustDevelopmentProjectOp, { projectId: id, trusted });
  expect((await trust(true)).status).toBe(204);
  const wb = await isolated(id, 'wb');
  await writeFile(join(wb.directory, 'README.md'), 'WB\n');
  const create = t.fake.createSession.bind(t.fake);
  let invalidated = false;
  vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
    const session = await create(input);
    if (change === '撤销项目授权') invalidated = (await trust(false)).status === 204;
    else {
      const moved = `${wb.directory}-moved`;
      await rename(wb.directory, moved);
      await cp(moved, wb.directory, { recursive: true });
      invalidated = true;
    }
    return session;
  });
  const review = await t.call(startGitReviewOp, { id, target: { kind: 'worktree', workspaceId: wb.id } });
  expect(review.status).toBe(201);
  expect(invalidated).toBe(true);
  expect(t.fake.sessions.at(-1)?.agent).toBe(reviewer.agent);
  expect(t.fake.prompts).toHaveLength(0);
  expect(review.body.status).toBe(AttemptStatus.Failed);
  expect((await t.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 0, queued: 0 });
});

it('同路径替换后不读取新目录，即使 Git 元数据、分支及待审文件逐字相同', async () => {
  const { project } = await addProject(t);
  const id = project.id;
  const wb = await isolated(id, 'wb');
  await writeFile(join(wb.directory, 'README.md'), 'WB\n');
  const target = { kind: 'worktree', workspaceId: wb.id } as const;
  t.fake.enqueue(
    script().callTool(McpToolName.SubmitFindings, {
      summary: '完成',
      findings: [{ severity: 'minor', category: 'tests', path: 'README.md', title: '测试', description: '补充测试' }],
    }),
    reviewer,
  );
  const started = await t.call(startGitReviewOp, { id, target });
  expect(started.status).toBe(201);
  await t.fake.settled();
  const reviewId = started.body.id;
  const moved = `${wb.directory}-moved`;
  await rename(wb.directory, moved);
  await cp(moved, wb.directory, { recursive: true });
  expect((await t.call(getGitReviewOp, { reviewId })).body).toMatchObject({ worktreeAvailable: false });
  const evidence = await t.call(readGitReviewEvidenceOp, { reviewId, path: 'README.md', side: DiffSide.New });
  expect(evidence.body).toMatchObject({ state: GitReviewEvidenceState.Unavailable, content: null, patch: null });
  expect((await t.call(startGitReviewOp, { id, target })).status).toBe(409);
  await rename(wb.directory, `${wb.directory}-copy`);
  await symlink(join(t.dataDir, 'missing'), wb.directory, 'junction');
  const exported = await t.call(exportGitReviewOp, { reviewId, targetDir: join(t.dataDir, 'report') });
  expect(exported.status).toBe(200);
  expect(await readFile(exported.body.path, 'utf8')).toContain(wb.id);
});
