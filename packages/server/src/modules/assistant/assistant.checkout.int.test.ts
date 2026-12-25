import { mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assistantInputSchema,
  cancelTaskOp,
  confirmAssistantCallOp,
  createAssistantTerminalOp,
  createConversationOp,
  createProjectOp,
  createTaskOp,
  DevelopmentRole,
  ErrorCode,
  GitCheckoutKind,
  getSettingsOp,
  gitCheckoutSchema,
  gitCreateCommitOp,
  gitDiffFileOp,
  gitDiffOp,
  gitLogOp,
  gitStageOp,
  gitStatusOp,
  gitUnstageOp,
  listConfirmationsOp,
  listTasksOp,
  MCP_APP_CALL,
  releaseDevelopmentWorkspaceOp,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  startGitReviewOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, taskInReview, workflowId } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { createRepoLocks } from '../git/index.ts';

async function invoke(t: TestApp, id: string, name: string, args: Record<string, unknown>) {
  t.fake.enqueue(script().callDeferredTool(name, args).text('ok'));
  const before = t.fake.toolCalls.length;
  expect((await t.call(sendAssistantMessageOp, { id, text: name, context: { page: 'home', params: {} } })).status).toBe(
    200,
  );
  await t.fake.settled();
  expect(t.fake.toolCalls).toHaveLength(before + 1);
  const call = t.fake.toolCalls.at(-1);
  expect(call).toMatchObject({ name: MCP_APP_CALL, requestedName: name });
  return call?.result;
}

it('P2 在 WB 读取状态与当前提交，即使三份检出都有同名文件', async () => {
  const t = await createTestApp();
  try {
    const {
      project: { id },
      b,
    } = await threeCheckouts(t);
    expect(await invoke(t, b.id, 'git_status', { id })).toMatchObject({
      branch: b.initial.branch,
      commit: b.initial.head,
    });
    expect(await invoke(t, b.id, 'git_file', { ref: 'HEAD', path: 'marker.txt' })).toMatchObject({
      content: 'WB_COMMIT\n',
    });
    const call = (name: string, args: Record<string, unknown> = {}) => invoke(t, b.id, name, args);
    expect(await call('git_branches')).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: b.initial.branch, current: true })]),
    });
    expect(await call('git_changes')).toMatchObject({
      staged: [{ path: 'index.txt' }],
      unstaged: expect.arrayContaining([expect.objectContaining({ path: 'WB_ONLY.txt' })]),
    });
    expect(await call('git_changeFile', { path: 'marker.txt', side: 'unstaged' })).toMatchObject({
      diff: expect.stringContaining('WB_DIRTY'),
    });
    expect(await call('git_changeFile', { path: 'index.txt', side: 'staged' })).toMatchObject({
      diff: expect.stringContaining('WB_STAGED'),
    });
    expect(await call('git_log', { ref: 'HEAD', limit: 1 })).toMatchObject({
      items: [{ sha: b.initial.head, subject: 'WB_REV' }],
    });
    expect(await call('git_commit', { sha: 'HEAD' })).toMatchObject({ sha: b.initial.head, subject: 'WB_REV' });
    const range = { from: 'HEAD~1', to: 'HEAD' };
    expect(await call('git_diff', range)).toMatchObject({
      files: expect.arrayContaining([expect.objectContaining({ path: 'WB_REV.txt' })]),
    });
    expect(await call('git_diffFile', { ...range, path: 'marker.txt' })).toMatchObject({
      diff: expect.stringContaining('WB_COMMIT'),
    });
    expect(await call('git_tree', { ref: 'HEAD' })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: 'WB_REV.txt' })]),
    });
    expect(await call('git_file', { ref: 'main', path: 'marker.txt' })).toMatchObject({ content: 'MAIN_COMMIT\n' });
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});
it('P2 批准 WB 暂存时只改变 WB 索引', async () => {
  const t = await createTestApp();
  try {
    const {
      project: { id },
      main,
      a,
      b,
    } = await threeCheckouts(t);
    expect(await invoke(t, b.id, 'git_stage', { id, paths: ['marker.txt'] })).toMatchObject({
      status: 'needs_confirmation',
    });
    const card = (await t.call(listConfirmationsOp, { id: b.id })).body.items[0];
    if (!card) throw new Error('Expected a pending confirmation');
    expect(card.gitTarget).toMatchObject({
      projectId: id,
      workspaceId: b.workspace.id,
      head: b.initial.head,
      branch: b.initial.branch,
    });
    expect(card).not.toHaveProperty('approval');
    expect(card.input).toEqual({
      id,
      paths: ['marker.txt'],
      checkout: { kind: 'workspace', workspaceId: b.workspace.id },
    });
    expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
    expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({ ok: true });
    await t.fake.settled();
    expect.soft(await main.snapshot()).toEqual(main.initial);
    expect.soft(await a.snapshot()).toEqual(a.initial);
    expect(await b.git('show', ':marker.txt')).toBe('WB_DIRTY');
  } finally {
    await t.close();
  }
});

async function pending(t: TestApp, id: string, tool: string, args: Record<string, unknown>) {
  expect(await invoke(t, id, tool, args)).toMatchObject({ status: 'needs_confirmation' });
  const card = (await t.call(listConfirmationsOp, { id })).body.items.at(-1);
  if (!card) throw new Error('Missing confirmation');
  return card;
}
const accept = async (t: TestApp, id: string) => {
  const { body, raw, status } = await t.call(confirmAssistantCallOp, { id });
  expect(status, raw.body).toBe(200);
  await t.fake.settled();
  return body.result;
};

it('P2 受权显式选择另一棵树、HTTP 查询与历史翻页，不能静默选择多个候选', async () => {
  const t = await createTestApp();
  try {
    const {
      main,
      a,
      b,
      project: { id },
    } = await threeCheckouts(t);
    const checkout = gitCheckoutSchema.parse({ kind: GitCheckoutKind.Workspace, workspaceId: a.workspace.id });
    const chat = (await t.call(createConversationOp, { projectId: id })).body;
    expect(await invoke(t, chat.id, 'git_status', {})).toMatchObject({ code: ErrorCode.ValidationFailed });
    expect(await invoke(t, chat.id, 'worktrees_list', {})).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ workspaces: [expect.objectContaining({ workspaceId: b.workspace.id })] }),
      ]),
    });
    expect(await invoke(t, b.id, 'git_status', { checkout })).toMatchObject({ branch: a.initial.branch });
    expect(await invoke(t, b.id, 'git_status', { checkout: { kind: GitCheckoutKind.Main } })).toMatchObject({
      branch: main.initial.branch,
    });
    expect(
      await invoke(t, b.id, 'git_status', { checkout: { kind: 'workspace', workspace: a.workspace.id } }),
    ).toMatchObject({ code: ErrorCode.ValidationFailed });
    expect(
      await invoke(t, b.id, 'git_status', { checkout: { kind: 'workspace', workspaceId: 'stale' } }),
    ).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    expect((await t.call(gitStatusOp, { id, checkout })).body).toMatchObject({ branch: a.initial.branch });
    const first = (await t.call(gitLogOp, { id, checkout, ref: 'HEAD', limit: 1 })).body;
    if (!first.nextCursor) throw new Error('Expected next log cursor');
    const parent = await a.git('rev-parse', 'HEAD~1');
    const comparison = (await t.call(gitDiffOp, { id, checkout, from: 'HEAD^', to: 'HEAD' })).body;
    expect(comparison).toMatchObject({ resolvedFrom: parent, resolvedTo: a.initial.head });
    await a.git('commit', '-qm', 'advance');
    expect(
      (
        await t.call(gitDiffFileOp, {
          id,
          checkout,
          from: comparison.resolvedFrom,
          to: comparison.resolvedTo,
          path: 'marker.txt',
        })
      ).body,
    ).toMatchObject({ diff: expect.stringContaining('WA_COMMIT') });
    const second = (await t.call(gitLogOp, { id, checkout, ref: 'HEAD', limit: 1, cursor: first.nextCursor })).body;
    expect(second.items[0]?.sha).toBe(parent);
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P2 索引撤销、暂存及提交使用 WB。默认项目授权不会跨到隔离树', async () => {
  const t = await createTestApp();
  try {
    const { main, a, b } = await threeCheckouts(t);
    const unchanged = async () => {
      expect(await main.snapshot()).toEqual(main.initial);
      expect(await a.snapshot()).toEqual(a.initial);
    };
    expect(
      (
        await t.call(updateSettingsOp, {
          'assistant.alwaysAllow': [gitStageOp.id, gitUnstageOp.id, gitCreateCommitOp.id],
        })
      ).status,
    ).toBe(200);
    const remove = await pending(t, b.id, 'git_unstage', { paths: ['index.txt'] });
    expect(await accept(t, remove.id)).toMatchObject({ ok: true });
    expect(await b.git('diff', '--cached')).toBe('');
    await unchanged();
    const add = await pending(t, b.id, 'git_stage', { paths: ['marker.txt'] });
    expect(await accept(t, add.id)).toMatchObject({ ok: true });
    expect(await b.git('diff', '--cached', '--name-only')).toBe('marker.txt');
    await unchanged();
    const commit = await pending(t, b.id, 'git_createCommit', { message: 'feat: use wb' });
    expect(commit.gitTarget?.staged).toEqual(['marker.txt']);
    expect(await accept(t, commit.id)).toMatchObject({ ok: true });
    expect(await b.git('show', 'HEAD:marker.txt')).toBe('WB_DIRTY');
    expect(await b.git('rev-parse', 'HEAD^')).toBe(b.initial.head);
    expect((await t.call(confirmAssistantCallOp, { id: commit.id })).status).toBe(409);
    await unchanged();
    const create = await pending(t, b.id, 'git_createBranch', { name: 'from-wb', startPoint: 'HEAD' });
    expect(await accept(t, create.id)).toMatchObject({ ok: true });
    expect(await b.git('rev-parse', 'from-wb')).toBe(await b.git('rev-parse', 'HEAD'));
    await unchanged();
    const before = await b.snapshot();
    for (const [name, args] of [
      ['git_createBranch', { name: 'must-not-exist', startPoint: 'HEAD', switch: true }],
      ['git_switchBranch', { branch: 'main' }],
      ['git_pull', {}],
    ] as const) {
      expect(await invoke(t, b.id, name, args)).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
      await unchanged();
      expect(await b.snapshot()).toEqual(before);
    }
    expect(await b.git('branch', '--list', 'must-not-exist')).toBe('');
  } finally {
    await t.close();
  }
});

it.each(['index', 'branch', 'role', 'replace', 'released', 'busy', 'restart'])(
  'P2 批准前目标复核 %s',
  async (reason) => {
    let t = await createTestApp();
    try {
      const { main, a, b } = await threeCheckouts(t);
      const card = await pending(t, b.id, 'git_createCommit', { message: 'feat: exact contents' });
      if (reason === 'index') {
        await b.write('index.txt', 'replacement');
        await b.git('add', 'index.txt');
      }
      if (reason === 'branch') await b.git('switch', '-c', 'other');
      if (reason === 'role')
        expect((await t.call(updateConversationOp, { id: b.id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
      if (reason === 'released') {
        await b.git('add', '-A');
        await b.git('commit', '-qm', 'final');
        expect((await t.call(releaseDevelopmentWorkspaceOp, { id: b.workspace.id })).status).toBe(204);
      }
      if (reason === 'replace') {
        await rename(b.directory, b.directory + '.original');
        await mkdir(b.directory);
        await b.write('marker.txt', 'new directory');
      }
      if (reason === 'restart') {
        const { dataDir, fake } = t;
        await t.close();
        t = await createTestApp({ dataDir, fake });
      }
      const before = reason === 'released' || reason === 'replace' ? undefined : await b.snapshot();
      const release = reason === 'busy' ? t.app.services.assistant.development.acquireWrite(b.directory) : undefined;
      try {
        const result = await accept(t, card.id);
        const code =
          reason === 'role'
            ? ErrorCode.McpToolNotAllowed
            : reason === 'busy'
              ? ErrorCode.AssistantWorkspaceBusy
              : ErrorCode.AssistantWorkspaceUnavailable;
        expect(result).toMatchObject(reason === 'restart' ? { ok: true } : { ok: false, error: { code } });
        expect((await t.call(listConfirmationsOp, { id: b.id })).body.items.at(-1)?.result).toEqual(result);
      } finally {
        release?.();
      }
      if (reason === 'restart') expect(await b.git('show', 'HEAD:index.txt')).toBe('WB_STAGED');
      else if (before) expect(await b.snapshot()).toEqual(before);
      if (reason === 'replace') expect(await readFile(join(b.directory, 'marker.txt'), 'utf8')).toBe('new directory');
      expect(await main.snapshot()).toEqual(main.initial);
      expect(await a.snapshot()).toEqual(a.initial);
    } finally {
      await t.close();
    }
  },
);

it('P2 主目录变更后旧卡失效，不留下永久授权', async () => {
  const t = await createTestApp();
  try {
    const { main, a, b, project } = await threeCheckouts(t);
    const chat = (await t.call(createConversationOp, { projectId: project.id })).body;
    const card = await pending(t, chat.id, 'git_stage', { checkout: { kind: 'main' }, paths: ['marker.txt'] });
    await main.git('switch', '-c', 'outside');
    const before = await main.snapshot();
    const confirmed = await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true });
    expect(confirmed.body.result).toMatchObject({ ok: false });
    expect((await t.call(getSettingsOp, {})).body['assistant.alwaysAllow']).not.toContain(gitStageOp.id);
    expect(await main.snapshot()).toEqual(before);
    expect(await a.snapshot()).toEqual(a.initial);
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P2 从 WB 按 HEAD 合并，审批固定源与目标提交，目标移动后不能覆盖', async () => {
  const t = await createTestApp();
  try {
    const { main, a, b } = await threeCheckouts(t);
    const target = 'release/pending';
    await b.git('branch', target, 'HEAD^');
    const base = await b.git('rev-parse', target);
    const merge = () =>
      pending(t, b.id, 'git_merge', { source: 'HEAD', target, strategy: 'merge', message: 'merge wb' });
    const first = await merge();
    expect(first.gitTarget).toMatchObject({
      workspaceId: b.workspace.id,
      refs: [{ sha: b.initial.head }, { name: target, sha: base }],
    });
    await a.git('branch', '-f', target, a.initial.head);
    expect(await accept(t, first.id)).toMatchObject({ ok: false });
    expect(await a.git('rev-parse', target)).toBe(a.initial.head);
    await b.git('branch', '-f', target, base);
    const fresh = await merge();
    expect(await accept(t, fresh.id)).toMatchObject({ ok: true, output: { merged: true } });
    expect(await main.git('show', target + ':marker.txt')).toBe('WB_COMMIT');
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P2 一次性推送授权不能跟着 origin 地址变化，也不储存远端地址', async () => {
  const t = await createTestApp();
  try {
    const { main, a, b } = await threeCheckouts(t);
    const origins = [join(t.dataDir, 'send.git'), join(t.dataDir, 'replacement.git')];
    for (const origin of origins) await main.git('init', '--bare', origin);
    const [one, two] = origins;
    if (!one || !two) throw new Error('Need two remotes');
    await main.git('remote', 'add', 'origin', one);
    const push = { branch: b.initial.branch };
    const card = await pending(t, b.id, 'git_push', push);
    expect(card.gitTarget?.remote).toBe('origin');
    expect(JSON.stringify(card)).not.toContain(one);
    await main.git('remote', 'set-url', '--push', 'origin', two);
    expect(await accept(t, card.id)).toMatchObject({ ok: false });
    t.fake.enqueue(
      script().requestPermission('bash', ['inspect'], { command: 'inspect' }).callDeferredTool('git_push', push),
    );
    const waiting = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === b.id && (!c.busy || !!c.pendingPermissions.length),
    );
    await t.call(sendAssistantMessageOp, {
      id: b.id,
      text: 'push',
      delivery: { mode: 'push' },
      context: { page: 'home', params: {} },
    });
    const permission = (await waiting).pendingPermissions[0];
    if (!permission) throw new Error('Expected a pending command before delivery');
    await main.git('remote', 'set-url', '--push', 'origin', one);
    await t.call(replyAssistantPermissionOp, { id: b.id, permissionId: permission.permissionId, reply: 'reject' });
    await t.fake.settled();
    expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    for (const origin of origins) expect(await main.git('-C', origin, 'branch', '--list')).toBe('');
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P4 切换只读身份后不能用旧任务卡创建正式任务', async () => {
  const t = await createTestApp();
  try {
    const { b, project } = await threeCheckouts(t);
    const card = await pending(t, b.id, 'tasks_create', {
      projectId: project.id,
      workflowId: await workflowId(t, 'feature'),
      requirement: 'implement test task',
      start: false,
    });
    expect(card.operationId).toBe(createTaskOp.id);
    expect((await t.call(updateConversationOp, { id: b.id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
    expect(await accept(t, card.id)).toMatchObject({ ok: false, error: { code: ErrorCode.McpToolNotAllowed } });
    expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
  } finally {
    await t.close();
  }
});

it('P2 正在写入的目录结束前不能重登记、建立终端或提前交出', async () => {
  const t = await createTestApp();
  try {
    const { b } = await threeCheckouts(t);
    expect((await t.call(createProjectOp, { repoPath: b.directory })).raw.json().error.code).toBe(
      ErrorCode.ProjectAlreadyExists,
    );
    const d = t.app.services.assistant.development;
    d.writes.claim(b.id, b.directory);
    const unlock = d.acquireWrite(b.directory, b.id);
    d.writes.release(b.id);
    expect(d.writes.holder(b.directory)).toBe(b.id);
    expect((await t.call(createAssistantTerminalOp, { id: b.id })).raw.json().error.code).toBe(
      ErrorCode.AssistantWorkspaceBusy,
    );
    unlock();
    expect(d.writes.holder(b.directory)).toBeUndefined();
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P2 新出现的清理候选不属于原确认范围', async () => {
  const t = await createTestApp();
  try {
    const { project, main, a, b } = await threeCheckouts(t);
    const card = await pending(t, b.id, 'worktrees_prune', {});
    expect(card.gitTarget?.prune).toEqual([]);
    const task = await taskInReview(t, project.id, { 'test.txt': 'modified' });
    const path = task.git.worktreePath;
    if (!path) throw new Error('Expected task worktree');
    await main.git('worktree', 'lock', path);
    await t.call(cancelTaskOp, { id: task.id });
    await main.git('worktree', 'unlock', path);
    expect(t.app.services.worktrees.findByTask(task.id)?.status).toBe('error');
    expect(await accept(t, card.id)).toMatchObject({ ok: false });
    expect(await readFile(join(path, 'test.txt'), 'utf8')).toBe('modified');
    const fresh = await pending(t, b.id, 'worktrees_prune', {});
    expect(fresh.gitTarget?.prune).toMatchObject([{ branch: task.git.branch }]);
    expect(await accept(t, fresh.id)).toMatchObject({ ok: true });
    expect(t.app.services.worktrees.findByTask(task.id)?.status).toBe('removed');
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
    expect(await b.snapshot()).toEqual(b.initial);
  } finally {
    await t.close();
  }
});

it('P2 旧版另存的隔离目录不能借项目入口获得主仓库写权限，分支候选取当前检出', async () => {
  const t = await createTestApp();
  try {
    const { project, main, a, b } = await threeCheckouts(t);
    const other = await addProject(t);
    using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
    db.prepare('UPDATE projects SET repo_path=? WHERE id=?').run(b.directory, other.project.id);
    const denied = await t.call(gitStageOp, { id: other.project.id, paths: ['marker.txt'] });
    expect(denied.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
    expect(await b.snapshot()).toEqual(b.initial);
    await b.git('switch', '-c', 'switched');
    const actual = await t.app.services.assistant.development.choices(project.id);
    expect(actual.find((w) => w.workspaceId === b.workspace.id)?.branch).toBe('switched');
    expect(await invoke(t, b.id, 'git_status', {})).toMatchObject({ branch: 'switched' });
    expect(await invoke(t, b.id, 'git_stage', { paths: ['marker.txt'] })).toMatchObject({
      code: ErrorCode.AssistantWorkspaceUnavailable,
    });
    expect(await b.snapshot()).toEqual({ ...b.initial, branch: 'switched' });
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
  } finally {
    await t.close();
  }
});

it('P2 同一仓库不同入口互斥更新共享引用，其他仓库可以同时执行', async () => {
  const t = await createTestApp();
  try {
    const { main, b } = await threeCheckouts(t);
    const other = await addProject(t);
    const locks = createRepoLocks();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const held = locks.run(b.directory, async () => {
      started.resolve();
      await release.promise;
      order.push('linked');
    });
    await started.promise;
    const next = locks.run(main.directory, async () => {
      order.push('main');
    });
    await locks.run(other.repo.path, async () => {
      order.push('other');
    });
    release.resolve();
    await Promise.all([held, next]);
    expect(order).toEqual(['other', 'linked', 'main']);
  } finally {
    await t.close();
  }
});

it('P3 审查目标在助手输入契约中保留，错拼不能降级到主目录', () => {
  const input = { id: 'project', target: { kind: 'worktree', workspaceId: 'WB' } };
  const schema = assistantInputSchema(startGitReviewOp);
  expect.soft(schema.parse(input)).toMatchObject(input);
  expect(schema.safeParse({ id: 'project', target: { kind: 'worktree', workspace: 'WB' } }).success).toBe(false);
});

it.each(['索引', '目录'])('P2 外层进程指向 WA 的 Git %s不能改变 WB 暂存目标', async (setting) => {
  const t = await createTestApp();
  try {
    const { main, a, b, project } = await threeCheckouts(t);
    const dir = await a.git('rev-parse', '--absolute-git-dir');
    try {
      if (setting === '索引') vi.stubEnv('GIT_INDEX_FILE', join(dir, 'index'));
      else {
        vi.stubEnv('GIT_DIR', dir);
        vi.stubEnv('GIT_WORK_TREE', a.directory);
      }
      const staged = await t.call(gitStageOp, {
        id: project.id,
        checkout: { kind: GitCheckoutKind.Workspace, workspaceId: b.workspace.id },
        paths: ['marker.txt'],
      });
      expect.soft(staged.status).toBe(204);
    } finally {
      vi.unstubAllEnvs();
    }
    expect.soft(await main.snapshot()).toEqual(main.initial);
    expect.soft(await a.snapshot()).toEqual(a.initial);
    expect(await b.git('show', ':marker.txt')).toBe('WB_DIRTY');
    expect(await b.git('show', ':index.txt')).toBe('WB_STAGED');
  } finally {
    await t.close();
  }
});
