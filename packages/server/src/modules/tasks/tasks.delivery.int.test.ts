import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  deliverTaskOp,
  ErrorCode,
  getTaskOp,
  getTaskTimelineOp,
  listInboxOp,
  pruneWorktreesOp,
  ServerEventType,
  type TaskDetailDTO,
  TeamPeriod,
  teamSummaryOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createTestRepo, type TestRepo } from '../../../test/helpers/git.ts';
import { addProject, taskInReview } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const GREET = { 'greet.ts': 'export const greet = () => "hi";\n' };
const FIXED = { 'greet.ts': 'export const greet = () => "hello";\n' };

async function inReview(edits: Record<string, string> = FIXED) {
  const { repo, project } = await addProject(t, { files: GREET });
  const task = await taskInReview(t, project.id, edits);
  return { repo, project, task };
}

const log = (repo: TestRepo, ...args: string[]) => repo.git('log', '--format=%s|%P|%an', ...args);
const openDeliveryItems = async (task: TaskDetailDTO) =>
  (await t.call(listInboxOp, { taskId: task.id, status: 'open' })).body.items.filter((i) => i.kind === 'delivery');

describe('交付：本地合并（09 §7）', () => {
  it('任务提交与 squash 提交带发起人 trailer，团队页把它们算在发起人名下；仓库没有配置邮箱时不加（D130）', async () => {
    const { repo, project } = await addProject(t, { files: GREET });
    await repo.git('config', 'user.name', 'Zhang San');
    await repo.git('config', 'user.email', 'zs@corp.com');
    const task = await taskInReview(t, project.id, FIXED);
    const trailer = 'Agent-Workflow-Requested-By: Zhang San <zs@corp.com>';
    // git ends the trailers with a newline of their own.
    const trailers = async (ref: string) =>
      (await repo.git('log', '-1', '--format=%an|%(trailers:only,unfold)', ref)).trim();
    expect(await trailers(task.git.branch ?? '')).toBe(`agent-workflow|${trailer}`);

    await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });
    expect(await trailers('main')).toBe(`agent-workflow|${trailer}`);
    const { body } = await t.call(teamSummaryOp, { id: project.id, period: TeamPeriod.Last30Days });
    expect(body.members.find((m) => m.key === 'zs@corp.com')?.metrics).toMatchObject({ commits: 1, taskCommits: 1 });
    expect(body.others).toEqual([]);

    await repo.git('config', 'user.email', '');
    const other = await taskInReview(t, project.id, { 'greet.ts': 'export const greet = () => "hey";\n' });
    expect(await trailers(other.git.branch ?? '')).toBe('agent-workflow|');
  });

  it('拒绝将任务分支交付到自身，保留分支提交和待合并状态', async () => {
    const { task, repo } = await inReview();
    const branch = task.git.branch ?? '';
    const tip = await repo.git('rev-parse', branch);
    const response = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash', targetBranch: branch });
    expect(response.raw.json()).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
    expect(await repo.git('rev-parse', branch)).toBe(tip);
    expect((await t.call(getTaskOp, { id: task.id })).body).toMatchObject({ status: 'review', lastDelivery: null });
  });

  it('设置了提交人时任务提交与 squash 提交都用它，团队页仍算发起人经 AI 任务的提交（D227）', async () => {
    const { repo, project } = await addProject(t, { files: GREET });
    await repo.git('config', 'user.name', 'Zhang San');
    await repo.git('config', 'user.email', 'zs@corp.com');
    await t.call(updateSettingsOp, { 'git.commitIdentity': { name: 'Corp Bot', email: 'bot@corp.com' } });
    const task = await taskInReview(t, project.id, FIXED);
    const identities = (ref: string) => repo.git('log', '-1', '--format=%an <%ae>|%cn <%ce>', ref);
    expect(await identities(task.git.branch ?? '')).toBe('Corp Bot <bot@corp.com>|Corp Bot <bot@corp.com>');

    await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });
    expect(await identities('main')).toBe('Corp Bot <bot@corp.com>|Corp Bot <bot@corp.com>');
    const { body } = await t.call(teamSummaryOp, { id: project.id, period: TeamPeriod.Last30Days });
    expect(body.members.find((m) => m.key === 'zs@corp.com')?.metrics).toMatchObject({ commits: 1, taskCommits: 1 });
    expect(body.members.map((m) => m.key)).not.toContain('bot@corp.com');
  });

  it('squash：主工作区在目标分支上，合并为一个提交；任务完成，worktree 与分支已清理，交付条目已处理', async () => {
    const { repo, task } = await inReview();
    const before = (await repo.git('rev-parse', 'main')).trim();

    const { status, body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });

    expect(status).toBe(200);
    const tip = (await repo.git('rev-parse', 'main')).trim();
    expect(body).toMatchObject({
      status: 'completed',
      lastDelivery: { strategy: 'squash', targetBranch: 'main', status: 'succeeded', commitSha: tip },
      git: { worktreeStatus: 'removed' },
    });
    expect((await log(repo, '-1', 'main')).trim()).toBe(`Fix the greeting (${task.key})|${before}|agent-workflow`);
    // The user's checkout of main follows the merge.
    expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
    expect(await repo.git('status', '--porcelain')).toBe('');
    expect(existsSync(task.git.worktreePath ?? '')).toBe(false);
    expect(await repo.git('branch', '--list', 'aw/*')).toBe('');
    expect(await openDeliveryItems(body)).toEqual([]);
    const timeline = (await t.call(getTaskTimelineOp, { id: task.id })).body.items;
    expect(timeline.filter((e) => e.entity === 'task').map((e) => e.toStatus)).toEqual([
      'preparing',
      'running',
      'review',
      'merging',
      'completed',
    ]);
  });

  it.each(['registered', 'before', 'merging'] as const)(
    '交付到附加检出时不接管同名分支的另一克隆 %s',
    async (change) => {
      const { repo, task } = await inReview();
      const holder = join(t.dataDir, 'integration');
      const replacement = join(t.dataDir, 'clone');
      const original = join(t.dataDir, 'before');
      const targetBranch = 'integration';
      await repo.git('worktree', 'add', '-q', '-b', targetBranch, holder);
      const before = await repo.git('rev-parse', targetBranch);
      // 新克隆有同名分支和任务提交。只看 HEAD、分支或文件内容都无法区分它们。
      await repo.git('clone', '-q', '--branch', targetBranch, repo.path, replacement);
      const replace = () => {
        renameSync(holder, original);
        renameSync(replacement, holder);
      };
      if (change === 'before') replace();
      const off = t.app.events.subscribe((event) => {
        if (
          change === 'merging' &&
          event.type === ServerEventType.TaskUpdated &&
          event.data.id === task.id &&
          event.data.status === 'merging'
        )
          replace();
      });
      const result = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash', targetBranch }).finally(off);
      expect(await repo.git('rev-parse', 'main')).toBe(before);
      expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(GREET['greet.ts']);
      if (change === 'registered') {
        const tip = await repo.git('rev-parse', targetBranch);
        expect(tip).not.toBe(before);
        expect(result.body).toMatchObject({
          status: 'completed',
          lastDelivery: { status: 'succeeded', targetBranch, commitSha: tip },
        });
        expect(await readFile(join(holder, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
        expect(await repo.git('-C', replacement, 'rev-parse', 'HEAD')).toBe(before);
        return;
      }
      expect.soft(await repo.git('-C', holder, 'rev-parse', 'HEAD')).toBe(before);
      expect.soft(await readFile(join(holder, 'greet.ts'), 'utf8')).toBe(GREET['greet.ts']);
      expect(await repo.git('-C', holder, 'status', '--porcelain')).toBe('');
      expect(await repo.git('rev-parse', targetBranch)).toBe(before);
      expect(await readFile(join(original, 'greet.ts'), 'utf8')).toBe(GREET['greet.ts']);
      expect((await t.call(getTaskOp, { id: task.id })).body).toMatchObject({
        status: 'review',
        git: { worktreeStatus: 'ready' },
      });
      if (change === 'before')
        expect(result.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
      else
        expect(result.body).toMatchObject({
          lastDelivery: { status: 'failed', error: { code: ErrorCode.AssistantWorkspaceUnavailable } },
        });
    },
  );

  it('merge：目标分支未检出时在临时 worktree 中合并，主工作区的其他分支与未提交改动不受影响；按设置保留分支', async () => {
    const { repo, task } = await inReview();
    await t.call(updateSettingsOp, { 'delivery.deleteBranchAfterMerge': false });
    await repo.git('checkout', '-q', '-b', 'mine');
    await writeFile(join(repo.path, 'scratch.txt'), 'my work in progress\n');

    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'merge' });

    expect(body).toMatchObject({ status: 'completed', lastDelivery: { status: 'succeeded' } });
    const [subject, parents] = (await log(repo, '-1', 'main')).trim().split('|');
    expect(subject).toBe(`Fix the greeting (${task.key})`);
    expect(parents?.split(' ')).toHaveLength(2);
    expect(await repo.git('show', 'main:greet.ts')).toBe(FIXED['greet.ts'].trimEnd());
    expect([await repo.git('branch', '--show-current'), await repo.git('status', '--porcelain')]).toEqual([
      'mine',
      '?? scratch.txt',
    ]);
    expect(await repo.git('worktree', 'list', '--porcelain')).not.toContain('aw-merge-');
    expect(await repo.git('branch', '--list', 'aw/*', '--format=%(refname:short)')).toBe(task.git.branch);
  });

  it('任务目录原地换分支后拒绝 rebase，保留三个分支与待交付状态，切回后仍可交付', async () => {
    const { repo, task } = await inReview();
    const { worktreePath, branch } = task.git;
    if (!worktreePath || !branch) throw new Error('Missing task checkout');
    const git = (...args: string[]) => repo.git('-C', worktreePath, ...args);
    await git('switch', '-c', 'unrelated');
    await writeFile(join(worktreePath, 'unrelated.txt'), 'unrelated');
    await git('add', 'unrelated.txt');
    await git('commit', '-m', 'unrelated');
    await writeFile(join(repo.path, 'main.txt'), 'main');
    await repo.git('add', 'main.txt');
    await repo.git('commit', '-m', 'advance main');
    const refs = await repo.git('show-ref', '--heads');
    const attempt = () => t.call(deliverTaskOp, { id: task.id, strategy: 'rebase' });
    const result = await attempt();
    expect.soft(await repo.git('show-ref', '--heads')).toEqual(refs);
    expect.soft(existsSync(join(worktreePath, 'main.txt'))).toBe(false);
    expect.soft(result.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
    expect((await t.call(getTaskOp, { id: task.id })).body).toMatchObject({ status: 'review', lastDelivery: null });
    await git('switch', branch);
    expect((await attempt()).body.status).toBe('completed');
    expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
    expect(existsSync(join(repo.path, 'unrelated.txt'))).toBe(false);
  });

  it('交付开始后检出切换，锁内复核拦截合并并保留原目录和全部引用', async () => {
    const { repo, task } = await inReview();
    const directory = task.git.worktreePath;
    if (!directory) throw new Error('Missing task checkout');
    await repo.git('-C', directory, 'branch', 'other');
    const head = join(await repo.git('-C', directory, 'rev-parse', '--absolute-git-dir'), 'HEAD');
    const refs = await repo.git('show-ref', '--heads');
    // 两个分支指向同一提交，模拟在审批与仓库锁之间切到另一分支。
    const off = t.app.events.subscribe((event) => {
      if (event.type === ServerEventType.TaskUpdated && event.data.id === task.id && event.data.status === 'merging')
        writeFileSync(head, 'ref: refs/heads/other\n');
    });
    const result = await t.call(deliverTaskOp, { id: task.id, strategy: 'merge' }).finally(off);
    expect.soft(await repo.git('show-ref', '--heads')).toBe(refs);
    expect.soft(await repo.git('-C', directory, 'branch', '--show-current')).toBe('other');
    expect(result.body).toMatchObject({
      status: 'review',
      lastDelivery: { status: 'failed', error: { code: ErrorCode.AssistantWorkspaceUnavailable } },
    });
  });

  it.each(['commit', 'file'] as const)('交付排队期间同分支新增内容时不继续合并或删除目录 %s', async (change) => {
    const { repo, task } = await inReview();
    const { worktreePath, branch } = task.git;
    if (!worktreePath || !branch) throw new Error('Missing task checkout');
    const target = await repo.git('rev-parse', 'main');
    const original = await repo.git('rev-parse', branch);
    const tree = await repo.git('rev-parse', `${branch}^{tree}`);
    const later = await repo.git('commit-tree', tree, '-p', original, '-m', 'later local commit');
    const marker = join(worktreePath, 'user-later.txt');
    const off = t.app.events.subscribe((event) => {
      if (event.type !== ServerEventType.TaskUpdated || event.data.id !== task.id || event.data.status !== 'merging')
        return;
      // 同一棵文件树的另一次提交，Git 状态依旧干净。
      if (change === 'commit') writeFileSync(join(repo.path, '.git', 'refs', 'heads', branch), `${later}\n`);
      else writeFileSync(marker, 'keep');
    });
    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' }).finally(off);
    expect.soft(await repo.git('rev-parse', 'main')).toBe(target);
    expect.soft(existsSync(worktreePath)).toBe(true);
    expect(body).toMatchObject({
      status: 'review',
      git: { worktreeStatus: 'ready' },
      lastDelivery: {
        status: 'failed',
        error: { code: change === 'commit' ? ErrorCode.AssistantWorkspaceUnavailable : ErrorCode.WorktreeDirty },
      },
    });
    expect(await repo.git('rev-parse', branch)).toBe(change === 'commit' ? later : original);
    if (change === 'file') expect(await readFile(marker, 'utf8')).toBe('keep');
  });

  it.each(['commit', 'file'] as const)('交付完成后自动清理前出现用户改动，保留目录和任务分支 %s', async (change) => {
    const { repo, task } = await inReview();
    const { worktreePath, branch } = task.git;
    if (!worktreePath || !branch) throw new Error('Missing task checkout');
    const marker = join(worktreePath, 'keep.txt');
    let saved = await repo.git('rev-parse', branch);
    const off = t.app.services.worktrees.onBeforeRemove(async () => {
      if (change === 'file') await writeFile(marker, 'keep');
      else {
        await repo.git('-C', worktreePath, 'commit', '--allow-empty', '-m', 'late user change');
        saved = await repo.git('rev-parse', branch);
      }
    });
    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' }).finally(off);
    expect.soft(existsSync(worktreePath)).toBe(true);
    expect(body).toMatchObject({
      status: 'completed',
      git: { worktreeStatus: 'error' },
      lastDelivery: { status: 'succeeded' },
    });
    expect(await repo.git('rev-parse', branch)).toBe(saved);
    expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
    if (change === 'file') expect(await readFile(marker, 'utf8')).toBe('keep');
  });

  it.each(['clean', 'tracked', 'untracked', 'stash'] as const)(
    '已初始化子模块的交付后清理保留迟到的修改 %s',
    async (change) => {
      const child = await createTestRepo({ files: { 'proof.txt': 'child' } });
      const { repo, project } = await addProject(t, { files: GREET });
      const subpath = 'lib with space';
      await repo.git('-c', 'protocol.file.allow=always', 'submodule', 'add', child.path, subpath);
      await repo.git('commit', '-m', 'Add a local dependency');
      const task = await taskInReview(t, project.id, FIXED);
      const { worktreePath, branch } = task.git;
      if (!worktreePath || !branch) throw new Error('Missing task checkout');
      await repo.git('-C', worktreePath, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
      const module = join(worktreePath, subpath);
      const marker = join(module, change === 'untracked' ? 'note.txt' : 'proof.txt');
      const saved = await repo.git('rev-parse', branch);
      expect(await readFile(join(module, 'proof.txt'), 'utf8')).toBe('child');
      const off = t.app.services.worktrees.onBeforeRemove(async () => {
        if (change === 'clean') return;
        // 项目的显示偏好不能使工作树回收忽略子模块的用户内容。
        await repo.git('config', `submodule.${subpath}.ignore`, 'all');
        await writeFile(marker, 'keep late edits');
        if (change === 'stash') await repo.git('-C', module, 'stash', 'push', '-m', 'keep my edits');
      });
      const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' }).finally(off);
      expect.soft(existsSync(worktreePath)).toBe(change !== 'clean');
      expect.soft(body).toMatchObject({
        status: 'completed',
        git: { worktreeStatus: change === 'clean' ? 'removed' : 'error' },
        lastDelivery: { status: 'succeeded' },
      });
      expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
      expect(await readFile(join(repo.path, subpath, 'proof.txt'), 'utf8')).toBe('child');
      expect(await readFile(join(child.path, 'proof.txt'), 'utf8')).toBe('child');
      if (change === 'clean') {
        expect(await repo.git('branch', '--list', branch)).toBe('');
        expect(await repo.git('worktree', 'list', '--porcelain')).not.toContain(worktreePath);
      } else {
        expect(await repo.git('rev-parse', branch)).toBe(saved);
        const content =
          change === 'stash' ? await repo.git('-C', module, 'show', 'stash:proof.txt') : await readFile(marker, 'utf8');
        expect(content).toBe('keep late edits');
      }
    },
  );

  it('rebase：任务提交接在前进的目标分支之后，按重放后的提交正常清理任务目录和分支', async () => {
    const { repo, task } = await inReview();
    const { branch, worktreePath } = task.git;
    if (!branch || !worktreePath) throw new Error('Missing task worktree');
    const original = await repo.git('rev-parse', branch);
    expect(existsSync(worktreePath)).toBe(true);
    await writeFile(join(repo.path, 'OTHER.md'), 'other\n');
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'meanwhile on main');

    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'rebase' });

    expect(body).toMatchObject({
      status: 'completed',
      git: { worktreeStatus: 'removed' },
      lastDelivery: { status: 'succeeded' },
    });
    expect(await repo.git('rev-parse', 'main')).not.toBe(original);
    expect(existsSync(worktreePath)).toBe(false);
    expect(await repo.git('branch', '--list', branch)).toBe('');
    const subjects = (await repo.git('log', '--format=%s', '--first-parent', 'main')).split('\n');
    expect(subjects.slice(1)).toEqual(['meanwhile on main', 'init']);
    expect(subjects[0]).toMatch(new RegExp(`^${task.key} `));
    expect(await repo.git('rev-list', '--merges', 'main')).toBe('');
    expect(await readFile(join(repo.path, 'greet.ts'), 'utf8')).toBe(FIXED['greet.ts']);
  });

  it('冲突：中止合并恢复原状，任务回到待合并，记录冲突文件，交付条目仍打开', async () => {
    const { repo, task } = await inReview();
    await writeFile(join(repo.path, 'greet.ts'), 'export const greet = () => "hey";\n');
    await repo.git('commit', '-q', '-am', 'conflicting change on main');
    const before = (await repo.git('rev-parse', 'main')).trim();

    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });

    expect(body).toMatchObject({
      status: 'review',
      lastDelivery: { status: 'conflict', conflictFiles: ['greet.ts'], error: { code: ErrorCode.DeliveryConflict } },
      git: { worktreeStatus: 'ready' },
    });
    expect((await repo.git('rev-parse', 'main')).trim()).toBe(before);
    expect(await repo.git('status', '--porcelain')).toBe('');
    expect(await openDeliveryItems(body)).toHaveLength(1);
  });

  it('主工作区在目标分支且有未提交改动：拒绝合并，不碰用户的改动，任务保持待合并', async () => {
    const { repo, task } = await inReview();
    await writeFile(join(repo.path, 'README.md'), 'my unsaved edit\n');

    const res = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });

    expect(res.status).toBe(409);
    expect(res.raw.json().error).toMatchObject({
      code: ErrorCode.DeliveryTargetDirty,
      details: { branch: 'main', files: ['README.md'] },
    });
    expect(await readFile(join(repo.path, 'README.md'), 'utf8')).toBe('my unsaved edit\n');
    expect((await t.call(getTaskOp, { id: task.id })).body).toMatchObject({ status: 'review', lastDelivery: null });
  });

  it('git 失败：交付记为失败，任务回到待合并可再试；目标分支不存在与报告策略用错各有错误码', async () => {
    const { repo, task } = await inReview();
    expect((await t.call(deliverTaskOp, { id: task.id, strategy: 'squash', targetBranch: 'nope' })).status).toBe(400);
    expect((await t.call(deliverTaskOp, { id: task.id, strategy: 'report_only' })).status).toBe(400);
    // Another git process holds the index of the main worktree.
    await writeFile(join(repo.path, '.git', 'index.lock'), '');

    const { body } = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });

    expect(body).toMatchObject({
      status: 'review',
      lastDelivery: { status: 'failed', error: { code: ErrorCode.GitCommandFailed } },
    });
  });

  it('清理监听失败和上次退出时正在移除的工作树都能再次清理', async () => {
    const { repo, project, task } = await inReview();
    const unsubscribe = t.app.services.worktrees.onBeforeRemove(async () => {
      throw new AppError(ErrorCode.InternalError, 'Preview failed to stop');
    });
    const delivered = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });
    unsubscribe();
    expect(delivered.body.git.worktreeStatus).toBe('error');
    await t.close();
    const db = new DatabaseSync(join(t.dataDir, 'app.db'));
    db.prepare("UPDATE worktrees SET status = 'removing' WHERE task_id = ?").run(task.id);
    db.close();
    t = await createTestApp({ dataDir: t.dataDir });
    await t.call(pruneWorktreesOp, { id: project.id });
    expect((await t.call(getTaskOp, { id: task.id })).body.git.worktreeStatus).toBe('removed');
    expect(await repo.git('branch', '--list', task.git.branch ?? '', '--format=%(refname:short)')).toBe(
      task.git.branch,
    );
  });

  it('应用在交付中退出：重启后交付记为中断，任务回到待合并', async () => {
    const { task } = await inReview();
    await t.close();
    // What the previous run left when it stopped during the merge.
    const db = new DatabaseSync(join(t.dataDir, 'app.db'));
    db.prepare(`UPDATE tasks SET status = 'merging' WHERE id = ?`).run(task.id);
    db.prepare(
      `INSERT INTO deliveries (id, task_id, strategy, target_branch, status, created_at) VALUES ('d1', ?, 'squash', 'main', 'running', 0)`,
    ).run(task.id);
    db.prepare(
      `INSERT INTO task_events (task_id, entity, entity_id, type, to_status, created_at) VALUES (?, 'delivery', 'd1', 'note', 'running', 0)`,
    ).run(task.id);
    db.close();

    t = await createTestApp({ dataDir: t.dataDir });

    expect((await t.call(getTaskOp, { id: task.id })).body).toMatchObject({
      status: 'review',
      lastDelivery: { id: 'd1', status: 'failed', error: { code: ErrorCode.DeliveryInterrupted } },
    });
  });
});
