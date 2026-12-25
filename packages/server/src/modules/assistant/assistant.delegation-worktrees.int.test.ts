import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  abortAttemptOp,
  applyDelegationOp,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  type DelegationChanges,
  delegateConversationOp,
  discardDelegationWorktreeOp,
  ErrorCode,
  getDelegationChangesOp,
  DevelopmentWorkspaceKind as Kind,
  openDevelopmentConversationOp,
  DevelopmentRole as Role,
  ServerEventType,
  startDebugAttemptOp,
  startGitReviewOp,
  stopDelegationOp,
  stopGitReviewOp,
  updateConversationOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { backendCommitter, runGit } from '../git/index.ts';

let app: TestApp;
let projectId: string;
let root: string;
beforeEach(async () => {
  app = await createTestApp();
  const { project, repo } = await addProject(app, { files: { 'shared.txt': 'main\n', '.gitignore': '.env\n' } });
  projectId = project.id;
  root = repo.path;
});
afterEach(async () => app.close());

const git = async (cwd: string, ...args: string[]) => (await runGit([...backendCommitter(), ...args], { cwd })).stdout;
const write = (dir: string, name: string, content: string) => writeFile(join(dir, name), content);
const read = (dir: string, name: string) => readFile(join(dir, name), 'utf8');
const childInput = (id: string) => ({
  id,
  requestId: randomUUID(),
  goal: '修订说明',
  expected: '文件明细',
  agentId: Role.Build,
  allowWrite: true,
  isolated: true,
});
async function open(kind: Kind = Kind.Isolated) {
  const { body: c } = await app.call(openDevelopmentConversationOp, { projectId, kind, agentId: Role.Build });
  return { id: c.id, workspace: app.app.services.assistant.workspaceOf(c.id) };
}
async function delegate(id: string) {
  const { status, body: job } = await app.call(delegateConversationOp, childInput(id));
  expect(status).toBe(201);
  if (app.app.services.assistant.get(job.childId).busy)
    await waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === job.childId && !c.busy);
  return { job, ref: { id, delegationId: job.id } };
}
function selection({ target, revision }: DelegationChanges) {
  if (!target || !revision) throw new Error('Missing apply destination');
  return { target: { projectId: target.projectId, workspaceId: target.workspaceId }, revision };
}
async function tip(directory: string, text: string) {
  await write(directory, 'shared.txt', text);
  await git(directory, 'add', 'shared.txt');
  await git(directory, 'commit', '-m', 'Set branch marker');
  return git(directory, 'rev-parse', 'HEAD');
}
async function evidence(directory: string) {
  return Promise.all([
    git(directory, 'branch', '--show-current'),
    git(directory, 'rev-parse', 'HEAD'),
    git(directory, 'diff', '--cached'),
    git(directory, 'status', '--porcelain'),
    read(directory, 'shared.txt'),
  ]);
}

it('从父实际提交派生，未提交和未跟踪文件不带入；预检冲突和应用均不碰旁支、主目录或子树暂存区', async () => {
  // 即使原仓库有可写远端，解决冲突和应用也只能改变选定的父工作区。
  const remote = join(app.dataDir, 'origin.git');
  await git(root, 'clone', '--bare', root, remote);
  await git(root, 'remote', 'add', 'origin', remote);
  const refs = () => git(remote, 'for-each-ref', '--format=%(refname) %(objectname)');
  const initialRefs = await refs();
  expect(initialRefs).toContain('refs/heads/main ');
  const other = (await open()).workspace.directory;
  const parent = await open();
  const current = parent.workspace.directory;
  await tip(other, 'WA\n');
  await write(other, 'shared.txt', 'WA pending\n');
  await git(other, 'add', 'shared.txt');
  await write(root, 'shared.txt', 'main pending\n');
  const head = await tip(current, 'WB committed\n');
  await write(current, 'shared.txt', 'WB pending\n');
  await write(current, 'private.txt', 'not part of HEAD');
  const { job, ref } = await delegate(parent.id);
  expect(await read(job.directory, 'shared.txt')).toBe('WB committed\n');
  expect(existsSync(join(job.directory, 'private.txt'))).toBe(false);
  expect(await git(job.directory, 'rev-parse', 'HEAD')).toBe(head);
  await write(job.directory, 'shared.txt', 'child\n');
  await write(job.directory, 'new.txt', 'staged');
  await git(job.directory, 'add', 'new.txt');
  await write(job.directory, 'new.txt', 'unstaged');
  const before = await Promise.all([root, other, job.directory].map(evidence));
  const view = await app.call(getDelegationChangesOp, ref);
  expect(view.body).toMatchObject({
    baseSha: head,
    blocked: 'conflict',
    revision: null,
    target: { projectId, workspaceId: parent.workspace.id, directory: current, head },
  });
  expect((await app.call(applyDelegationOp, { ...ref, release: true })).body).toMatchObject({
    error: { code: ErrorCode.GitCommandFailed },
  });
  expect(await read(current, 'shared.txt')).toBe('WB pending\n');
  expect(await refs()).toBe(initialRefs);
  expect(existsSync(join(current, 'new.txt'))).toBe(false);
  await write(current, 'shared.txt', 'WB committed\n');
  const confirmed = selection((await app.call(getDelegationChangesOp, ref)).body);
  await write(job.directory, 'new.txt', 'later');
  expect((await app.call(applyDelegationOp, { ...ref, ...confirmed })).status).toBe(409);
  expect(existsSync(join(current, 'new.txt'))).toBe(false);
  await write(job.directory, 'new.txt', 'unstaged');
  const result = await app.call(applyDelegationOp, { ...ref, ...confirmed });
  expect(result.body).toMatchObject({ appliedFiles: ['new.txt', 'shared.txt'], released: false });
  expect((await app.call(getDelegationChangesOp, ref)).body.blocked).toBe('present');
  expect(await read(current, 'shared.txt')).toBe('child\n');
  expect(await read(current, 'new.txt')).toBe('unstaged');
  expect(await read(current, 'private.txt')).toBe('not part of HEAD');
  expect(await Promise.all([root, other, job.directory].map(evidence))).toEqual(before);
  expect(await refs()).toBe(initialRefs);
});

it('重启后以原来源核对同路径替换、工作区释放，保留子树差异且不回落主目录', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  await write(job.directory, 'new.txt', 'local child data');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });
  expect(selection((await app.call(getDelegationChangesOp, ref)).body)).toEqual(selected);
  const prior = workspace.directory + '-old';
  await rename(workspace.directory, prior);
  await mkdir(workspace.directory);
  await copyFile(join(prior, '.git'), join(workspace.directory, '.git'));
  const check = async () => {
    const preview = await app.call(getDelegationChangesOp, ref);
    expect(preview.body).toMatchObject({ files: [{ path: 'new.txt' }], blocked: 'unavailable', revision: null });
    expect((await app.call(applyDelegationOp, { ...ref, ...selected, release: true })).status).toBe(409);
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(existsSync(join(workspace.directory, 'new.txt'))).toBe(false);
    expect(await read(job.directory, 'new.txt')).toBe('local child data');
  };
  await check();
  await rename(workspace.directory, prior + '-replacement');
  await rename(prior, workspace.directory);
  await app.app.services.assistant.development.release(workspace.id);
  await check();
});

it('原父目录更换分支或降为只读后，不允许用旧预览或旧的同项目调用直接写回', async () => {
  const { id } = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  await write(job.directory, 'new.txt', 'child');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  await git(root, 'switch', '-c', 'moved');
  for (const input of [ref, { ...ref, ...selected }])
    expect((await app.call(applyDelegationOp, input)).status).toBe(409);
  await git(root, 'switch', 'main');
  expect((await app.call(updateConversationOp, { id, agentId: Role.Readonly })).status).toBe(200);
  expect((await app.call(getDelegationChangesOp, ref)).body.blocked).toBe('scope');
  expect((await app.call(applyDelegationOp, { ...ref, ...selected })).status).toBe(403);
  expect(existsSync(join(root, 'new.txt'))).toBe(false);
});

it('父或子任一目录被其他会话占用时，不覆盖或释放既有租约', async () => {
  const { id } = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  const { writes } = app.app.services.assistant.development;
  await write(job.directory, 'new.txt', 'child');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  for (const directory of [root, job.directory]) {
    const owner = randomUUID();
    writes.claim(owner, directory);
    try {
      expect((await app.call(getDelegationChangesOp, ref)).body.blocked).toBe('busy');
      const result = await app.call(applyDelegationOp, { ...ref, ...selected });
      expect(result.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
      expect(writes.holder(directory)).toBe(owner);
      expect(writes.holder(directory === root ? job.directory : root)).toBeUndefined();
      expect(existsSync(join(root, 'new.txt'))).toBe(false);
    } finally {
      writes.release(owner);
    }
  }
});

it('合回成功但子树还有未纳入补丁的忽略文件时，保留原工作树和本地资料', async () => {
  const { id } = await open();
  const { job, ref } = await delegate(id);
  await write(job.directory, 'new.txt', 'child');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  await write(job.directory, '.env', 'local');
  const applied = await app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  expect(applied.body).toEqual({ appliedFiles: ['new.txt'], released: false, empty: false });
  expect(await read(job.directory, '.env')).toBe('local');
});

it('预览后强制暂存的忽略文件没有进入补丁，合回其余文件后保留原件与真实暂存区', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  await write(job.directory, 'deliver.txt', 'deliver');
  await git(job.directory, 'add', 'deliver.txt');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  await write(job.directory, '.env', 'local only');
  await git(job.directory, 'add', '-f', '.env');
  const staged = await git(job.directory, 'ls-files', '--stage');
  const applied = await app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  expect(applied.body).toEqual({ appliedFiles: ['deliver.txt'], released: false, empty: false });
  expect(await read(workspace.directory, 'deliver.txt')).toBe('deliver');
  expect(existsSync(join(workspace.directory, '.env'))).toBe(false);
  expect(await read(job.directory, '.env')).toBe('local only');
  expect(await git(job.directory, 'show', ':.env')).toBe('local only');
  expect(await git(job.directory, 'ls-files', '--stage')).toBe(staged);
});

it('普通暂存的重命名和未跟踪文件均已合回时可以自动释放子树', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  await git(job.directory, 'mv', 'shared.txt', '新说明.txt');
  await write(job.directory, 'extra.txt', 'extra');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  const applied = await app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  expect(applied.body).toMatchObject({ released: true, empty: false });
  expect(existsSync(job.directory)).toBe(false);
  expect(existsSync(join(workspace.directory, 'shared.txt'))).toBe(false);
  expect(await read(workspace.directory, '新说明.txt')).toBe('main\n');
  expect(await read(workspace.directory, 'extra.txt')).toBe('extra');
});

it('合回时按原始字节传递非 UTF-8 文本、中文文件和二进制补丁，普通暂存内容已合回即可释放', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  const files = new Map([
    ['gbk.txt', Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])],
    ['说明.txt', Buffer.from('中文说明\n')],
    ['binary.bin', Buffer.from([0, 0xff, 0x80, 0x01, 0x0a])],
  ]);
  for (const [name, data] of files) await writeFile(join(job.directory, name), data);
  await git(job.directory, 'add', '说明.txt');
  const view = await app.call(getDelegationChangesOp, ref);
  expect(view.body.files.map((file) => file.path).sort()).toEqual([...files.keys()].sort());
  const applied = await app.call(applyDelegationOp, { ...ref, ...selection(view.body), release: true });
  expect(applied.body).toMatchObject({ released: true, empty: false });
  for (const [name, data] of files) {
    expect(await readFile(join(workspace.directory, name))).toEqual(data);
    expect(existsSync(join(root, name))).toBe(false);
  }
});

it('目标已写入后 Git 拒绝移除子树，返回已合回的文件，解除锁定后只需单独清理', async () => {
  const { id } = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  await write(job.directory, 'applied.txt', 'child');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  // 仅在主目录已出现该文件、清理复查子树补丁时加锁。一次 --force 无法移除已锁定的工作树。
  await mkdir(join(root, '.git', 'info'), { recursive: true });
  await writeFile(join(root, '.git', 'info', 'attributes'), 'applied.txt filter=hold-tree\n');
  await git(
    root,
    'config',
    'filter.hold-tree.clean',
    'if test -f .git && test -f "$(git rev-parse --git-common-dir)/../applied.txt"; then git worktree lock --reason cleanup-test .; fi; cat',
  );
  const result = await app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  expect(await read(root, 'applied.txt')).toBe('child');
  expect(await git(root, 'worktree', 'list', '--porcelain')).toContain('locked cleanup-test');
  expect(await read(job.directory, 'applied.txt')).toBe('child');
  expect(result.status, result.raw.body).toBe(200);
  expect(result.body).toEqual({ appliedFiles: ['applied.txt'], released: false, empty: false });
  expect(app.logs).toContainEqual(
    expect.objectContaining({
      delegationId: job.id,
      workspaceId: job.workspaceId,
      code: ErrorCode.GitCommandFailed,
      exitCode: expect.any(Number),
    }),
  );
  await git(root, 'config', '--unset', 'filter.hold-tree.clean');
  expect((await app.call(discardDelegationWorktreeOp, ref)).status).toBe(409);
  await git(root, 'worktree', 'unlock', job.directory);
  expect((await app.call(getDelegationChangesOp, ref)).body.blocked).toBe('present');
  expect((await app.call(discardDelegationWorktreeOp, ref)).status).toBe(204);
  expect(existsSync(job.directory)).toBe(false);
  expect(await read(root, 'applied.txt')).toBe('child');
});

it('同目录的终端、执行尝试和子树正在进行的 Git 审查分别阻止合回，停止后原预览仍可核对', async () => {
  const { id } = await open(Kind.Direct);
  const other = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  if (!job.workspaceId) throw new Error('Missing child worktree');
  await write(job.directory, 'child.txt', 'child data');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  const apply = () => app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  const blocked = async () => {
    expect((await app.call(getDelegationChangesOp, ref)).body).toMatchObject({ blocked: 'busy', revision: null });
    expect((await apply()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
    expect(existsSync(join(root, 'child.txt'))).toBe(false);
    expect(await read(job.directory, 'child.txt')).toBe('child data');
  };
  const terminal = await app.call(createAssistantTerminalOp, { id: other.id });
  expect(terminal.status).toBe(201);
  await blocked();
  await app.call(closeAssistantTerminalOp, { id: other.id, terminalId: terminal.body.id });
  app.fake.enqueue(script().hang());
  const attempt = await app.call(startDebugAttemptOp, { directory: root, requirement: '核对目标目录' });
  expect(attempt.status).toBe(201);
  await blocked();
  await app.call(abortAttemptOp, { id: attempt.body.id });
  app.fake.enqueue(script().hang());
  const review = await app.call(startGitReviewOp, {
    id: projectId,
    target: { kind: 'worktree', workspaceId: job.workspaceId },
  });
  expect(review.status).toBe(201);
  await blocked();
  const discarded = await app.call(discardDelegationWorktreeOp, ref);
  expect(discarded.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  await app.call(stopGitReviewOp, { reviewId: review.body.id });
  expect((await apply()).body).toMatchObject({ appliedFiles: ['child.txt'], released: true });
  expect(await read(root, 'child.txt')).toBe('child data');
  expect(existsSync(job.directory)).toBe(false);
});

it('子树换到非登记分支后，预览保留差异，应用和清理均拒绝', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  await write(job.directory, 'pending.txt', 'child');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  await git(job.directory, 'switch', '-c', 'different-child');
  const preview = await app.call(getDelegationChangesOp, ref);
  expect(preview.body).toMatchObject({
    branch: 'different-child',
    blocked: 'unavailable',
    revision: null,
    files: [{ path: 'pending.txt' }],
  });
  expect((await app.call(applyDelegationOp, { ...ref, ...selected, release: true })).status).toBe(409);
  expect((await app.call(discardDelegationWorktreeOp, ref)).status).toBe(409);
  expect(await read(job.directory, 'pending.txt')).toBe('child');
  for (const path of [root, workspace.directory]) expect(existsSync(join(path, 'pending.txt'))).toBe(false);
});

it('合回最终文件后仍保留子树独有的暂存版本', async () => {
  const { id, workspace } = await open();
  const { job, ref } = await delegate(id);
  await write(job.directory, 'shared.txt', 'staged only');
  await git(job.directory, 'add', 'shared.txt');
  await write(job.directory, 'shared.txt', 'final');
  const selected = selection((await app.call(getDelegationChangesOp, ref)).body);
  const result = await app.call(applyDelegationOp, { ...ref, ...selected, release: true });
  expect(result.body).toMatchObject({ appliedFiles: ['shared.txt'], released: false });
  expect(await read(workspace.directory, 'shared.txt')).toBe('final');
  expect(await read(root, 'shared.txt')).toBe('main\n');
  expect(await read(job.directory, 'shared.txt')).toBe('final');
  expect(await git(job.directory, 'show', ':shared.txt')).toBe('staged only');
});

it('父目录仍有未解决的合并冲突时，不能绕过预检应用其他文件', async () => {
  const { id } = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  await write(job.directory, 'pending.txt', 'child');
  await git(root, 'switch', '-c', 'other');
  await tip(root, 'other');
  await git(root, 'switch', 'main');
  await tip(root, 'ours');
  const merge = await runGit([...backendCommitter(), 'merge', 'other'], { cwd: root, okExitCodes: [1] });
  expect(merge.exitCode).toBe(1);
  const prior = await evidence(root);
  const preview = await app.call(getDelegationChangesOp, ref);
  expect(preview.body).toMatchObject({ blocked: 'conflict', revision: null });
  expect((await app.call(applyDelegationOp, ref)).body).toMatchObject({ error: { code: ErrorCode.GitCommandFailed } });
  expect(await evidence(root)).toEqual(prior);
  expect(existsSync(join(root, 'pending.txt'))).toBe(false);
  expect(await read(job.directory, 'pending.txt')).toBe('child');
});

it('旧记录保留同项目 API，仍拒绝模型或 REST 伪造的内部定位', async () => {
  const { id } = await open(Kind.Direct);
  const { job, ref } = await delegate(id);
  await write(job.directory, 'old.txt', 'legacy');
  const db = new DatabaseSync(join(app.dataDir, DATABASE_FILE));
  try {
    db.prepare('UPDATE assistant_delegations SET checkout=NULL WHERE id=?').run(job.id);
  } finally {
    db.close();
  }
  expect((await app.call(applyDelegationOp, ref)).body.appliedFiles).toEqual(['old.txt']);
  expect(await read(root, 'old.txt')).toBe('legacy');
  for (const extra of [
    { delegationSource: { directory: root } },
    { targetProjectId: 'other' },
    { checkout: { directory: root } },
  ]) {
    expect((await app.call(delegateConversationOp, { ...childInput(id), ...extra })).status).toBe(400);
  }
});

it('完成的中间委派还有运行中的后代时，祖先工作树不能被释放', async () => {
  const { id, workspace } = await open();
  const { job } = await delegate(id);
  app.fake.enqueue(script().hang());
  const nested = await app.call(delegateConversationOp, childInput(job.childId));
  expect(nested.status).toBe(201);
  await expect(app.app.services.assistant.development.release(workspace.id)).rejects.toMatchObject({
    code: ErrorCode.AssistantWorkspaceBusy,
  });
  expect((await app.call(stopDelegationOp, { id })).status).toBe(204);
  await app.app.services.assistant.development.release(workspace.id);
  expect(existsSync(workspace.directory)).toBe(false);
});
