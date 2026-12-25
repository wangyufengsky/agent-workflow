import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cancelTaskOp,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  ErrorCode,
  getPreviewOp,
  getTaskOp,
  openDevelopmentConversationOp,
  PreviewState,
  type ProjectPreview,
  ServerEventType,
  snapshotProjectFileOp,
  startPreviewOp,
  stopPreviewOp,
  taskDiffOp,
  trialPreviewOp,
  updateProjectOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, taskReaches } from '../../../test/helpers/tasks.ts';

/** Answers every request with the directory it runs in, once listening on PORT. */
const SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end(process.cwd()))
  .listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
`;
/** Counts its runs in the worktree. */
const SETUP = `import { appendFileSync } from 'node:fs';
appendFileSync('setup-runs.txt', 'x');
`;
const PREVIEW: ProjectPreview = {
  command: 'node server.mjs',
  setupCommand: 'node setup.mjs',
  readyPath: '/',
  pages: ['/'],
  extraOrigins: [],
};

let t: TestApp;
afterEach(async () => t.close());

/** A task paused for plan review: its worktree is ready and nothing else runs in it. */
async function taskWithWorktree(options: { preview?: ProjectPreview | null } = {}) {
  const { project, repo } = await addProject(t, { files: { 'server.mjs': SERVER, 'setup.mjs': SETUP } });
  await t.call(updateProjectOp, { id: project.id, preview: options.preview === undefined ? PREVIEW : options.preview });
  const reviewing = taskReaches(t, 'plan_review');
  const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', checkpoints: { confirm_plan: true } });
  await reviewing;
  const worktree = t.app.services.worktrees.findByTask(task.id);
  if (worktree === undefined) throw new Error('No worktree');
  return { project, task, worktree, repo };
}

async function replaceCheckout(path: string) {
  const previous = `${path}.previous`;
  await rename(path, previous);
  await mkdir(path);
  await writeFile(join(path, '.git'), await readFile(join(previous, '.git')));
  await writeFile(join(path, 'setup.mjs'), SETUP);
  await writeFile(join(path, 'server.mjs'), 'process.exit(1)');
}

const answers = async (url: string | null) => {
  if (url === null) throw new Error('No preview address');
  return (await fetch(url)).text();
};
const refuses = (url: string | null) => expect(fetch(`${url}`)).rejects.toThrow();

describe('页面预览', () => {
  it('在任务的 worktree 里启动开发服务器，停止后端口不再响应', async () => {
    t = await createTestApp();
    const { task, worktree } = await taskWithWorktree();

    const { status, body: running } = await t.call(startPreviewOp, { taskId: task.id });
    expect(status).toBe(200);
    expect(running).toMatchObject({ taskId: task.id, state: 'running', logTail: expect.stringContaining('listening') });
    expect(await answers(running.url)).toBe(worktree.path);

    const { body: stopped } = await t.call(stopPreviewOp, { taskId: task.id });
    expect(stopped).toMatchObject({ state: 'stopped', url: null });
    await refuses(running.url);
    expect((await t.call(getPreviewOp, { taskId: task.id })).body.state).toBe('stopped');
  });

  it('任务预览进程启动后换了分支，就绪时拒绝回传地址并停止该进程', async () => {
    t = await createTestApp();
    const { task, repo, worktree } = await taskWithWorktree({
      preview: { ...PREVIEW, command: 'git switch -c unrelated && node server.mjs' },
    });
    const response = await t.call(startPreviewOp, { taskId: task.id });
    const launch = t.app.services.previews.launchDetails(task.id);
    if (!launch) throw new Error('Missing preview launch');
    expect(launch.readyStatus).toBe(200);
    expect(response.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
    expect((await t.call(getPreviewOp, { taskId: task.id })).body).toMatchObject({
      state: PreviewState.Failed,
      url: null,
    });
    await refuses(launch.readyUrl);
    expect(await repo.git('-C', worktree.path, 'branch', '--show-current')).toBe('unrelated');
    expect(await repo.git('branch', '--show-current')).toBe('main');
  });

  it.each(['replace', 'branch', 'backlink'] as const)(
    '任务检出失效后不能启动预览、读取附件或获取当前差异 %s',
    async (change) => {
      t = await createTestApp();
      const { project, task, worktree, repo } = await taskWithWorktree();
      const path = worktree.path;
      if (change === 'replace') await replaceCheckout(path);
      else if (change === 'branch') await repo.git('-C', path, 'switch', '-c', 'unrelated');
      else {
        const metadata = await repo.git('-C', path, 'rev-parse', '--absolute-git-dir');
        await writeFile(join(metadata, 'gitdir'), `${join(`${path}-other`, '.git')}\n`);
      }
      const copied = await t.call(snapshotProjectFileOp, { projectId: project.id, taskId: task.id, path: 'setup.mjs' });
      const diff = await t.call(taskDiffOp, { id: task.id });
      const preview = await t.call(startPreviewOp, { taskId: task.id });
      for (const response of [copied, diff, preview])
        expect.soft(response.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
      expect.soft(existsSync(join(path, 'setup-runs.txt'))).toBe(false);
      expect((await t.call(getTaskOp, { id: task.id })).body.id).toBe(task.id);
    },
  );

  it('前端任务从唯一的子目录启动页面，保留项目级预览配置为空', async () => {
    t = await createTestApp();
    const folder = "web's ui";
    const { project } = await addProject(t, {
      files: {
        [`${folder}/package.json`]: JSON.stringify({ name: 'preview-fixture', scripts: { dev: 'node server.mjs' } }),
        [`${folder}/package-lock.json`]: JSON.stringify({
          name: 'preview-fixture',
          lockfileVersion: 3,
          packages: { '': { name: 'preview-fixture' } },
        }),
        [`${folder}/server.mjs`]: SERVER,
      },
    });
    expect(project.preview).toBeNull();
    const reviewing = taskReaches(t, 'plan_review');
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'frontend',
      checkpoints: { confirm_plan: true },
    });
    await reviewing;
    const worktree = t.app.services.worktrees.findByTask(task.id);
    if (worktree === undefined) throw new Error('No worktree');
    const response = await t.call(startPreviewOp, { taskId: task.id });
    expect(response.status).toBe(200);
    expect(await answers(response.body.url)).toBe(join(worktree.path, folder));

    const stopped = await t.call(stopPreviewOp, { taskId: task.id });
    expect(stopped.body).toMatchObject({ state: 'stopped', url: null });
    await refuses(response.body.url);
  });

  it('安装命令只在这个 worktree 第一次启动前运行', async () => {
    t = await createTestApp();
    const { task, worktree } = await taskWithWorktree();
    await t.call(startPreviewOp, { taskId: task.id });
    await t.call(stopPreviewOp, { taskId: task.id });
    await t.call(startPreviewOp, { taskId: task.id });

    expect(await readFile(join(worktree.path, 'setup-runs.txt'), 'utf8')).toBe('x');
  });

  it('开发服务器没就绪就退出时 PREVIEW_START_FAILED，预览为 failed 并保留日志末尾', async () => {
    t = await createTestApp();
    const { task } = await taskWithWorktree({
      preview: { ...PREVIEW, command: `node -e "console.log('boom'); process.exit(3)"` },
    });

    const { status, raw } = await t.call(startPreviewOp, { taskId: task.id });
    expect(status).toBe(502);
    expect(raw.json()).toMatchObject({
      error: { code: ErrorCode.PreviewStartFailed, details: { logTail: expect.stringContaining('boom') } },
    });
    expect((await t.call(getPreviewOp, { taskId: task.id })).body).toMatchObject({
      state: 'failed',
      logTail: expect.stringContaining('boom'),
    });
  });

  it('项目没有预览设置时 PREVIEW_NOT_CONFIGURED，任务还没有 worktree 时 STATE_TRANSITION_INVALID', async () => {
    t = await createTestApp();
    const { task } = await taskWithWorktree({ preview: null });
    expect((await t.call(startPreviewOp, { taskId: task.id })).raw.json()).toMatchObject({
      error: { code: ErrorCode.PreviewNotConfigured },
    });

    const { project } = await addProject(t);
    const draft = await createTask(t, { projectId: project.id, workflow: 'bugfix', start: false });
    expect((await t.call(startPreviewOp, { taskId: draft.id })).raw.json()).toMatchObject({
      error: { code: ErrorCode.StateTransitionInvalid },
    });
  });

  it('删除任务的 worktree 前先停止预览', async () => {
    t = await createTestApp();
    const { task } = await taskWithWorktree();
    const { body: running } = await t.call(startPreviewOp, { taskId: task.id });

    expect((await t.call(cancelTaskOp, { id: task.id })).body.status).toBe('cancelled');
    expect((await t.call(getPreviewOp, { taskId: task.id })).body.state).toBe('stopped');
    await refuses(running.url);
  });

  it('没有标签页在用时空闲到期即停止；有标签页在用时不停', async () => {
    const clock = createFakeClock();
    t = await createTestApp({ clock });
    const { task } = await taskWithWorktree();
    await t.call(startPreviewOp, { taskId: task.id });
    const previews = t.app.services.previews;
    const idleMs = 10 * 60_000;

    previews.acquire(task.id);
    clock.advance(idleMs);
    expect(previews.get(task.id).state).toBe('running');

    const stopped = waitForEvent(t.app.events, ServerEventType.PreviewUpdated, (p) => p.state === 'stopped');
    previews.release(task.id);
    clock.advance(idleMs);
    await stopped;
  });

  it('达到同时运行上限时停掉最久没用的空闲预览；都在用时 PREVIEW_LIMIT_REACHED，页面体检则排队', async () => {
    t = await createTestApp();
    await t.call(updateSettingsOp, { 'preview.maxRunning': 1 });
    const first = await taskWithWorktree();
    const second = await taskWithWorktree();
    const { body: firstRunning } = await t.call(startPreviewOp, { taskId: first.task.id });

    expect((await t.call(startPreviewOp, { taskId: second.task.id })).body.state).toBe('running');
    expect((await t.call(getPreviewOp, { taskId: first.task.id })).body.state).toBe('stopped');
    await refuses(firstRunning.url);

    t.app.services.previews.acquire(second.task.id);
    const { status, raw } = await t.call(startPreviewOp, { taskId: first.task.id });
    expect(status).toBe(409);
    expect(raw.json()).toMatchObject({
      error: { code: ErrorCode.PreviewLimitReached, details: { maxRunning: 1, taskIds: [second.task.id] } },
    });

    // A page check waits for room (29 §4.4): the other preview's tab lets go of it.
    const queued = t.app.services.previews.start(first.task.id, { queue: new AbortController().signal });
    t.app.services.previews.release(second.task.id);
    expect((await queued).state).toBe('running');
    expect((await t.call(getPreviewOp, { taskId: second.task.id })).body.state).toBe('stopped');
  });

  it.each(['replace', 'branch'] as const)('排队时失效的工作树不能沿用入队时的预览许可 %s', async (change) => {
    t = await createTestApp();
    await t.call(updateSettingsOp, { 'preview.maxRunning': 1 });
    const first = await taskWithWorktree();
    const second = await taskWithWorktree();
    const { previews } = t.app.services;
    await previews.start(first.task.id);
    previews.acquire(first.task.id);
    const queued = previews.start(second.task.id, { queue: new AbortController().signal });
    if (change === 'replace') await replaceCheckout(second.worktree.path);
    else await second.repo.git('-C', second.worktree.path, 'switch', '-c', 'unrelated');
    previews.release(first.task.id);
    await expect(queued).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    expect(existsSync(join(second.worktree.path, 'setup-runs.txt'))).toBe(false);
  });

  it('项目试运行执行主目录脚本前检查同目录终端和写占用，允许自己项目的独立任务预览', async () => {
    t = await createTestApp();
    const { project, task } = await taskWithWorktree();
    const projectId = project.id;
    const { id } = (await t.call(openDevelopmentConversationOp, { projectId, kind: 'direct' })).body;
    const terminal = await t.call(createAssistantTerminalOp, { id });
    expect(terminal.status).toBe(201);
    const busy = { error: { code: ErrorCode.AssistantWorkspaceBusy } };
    expect.soft((await t.call(trialPreviewOp, { projectId })).raw.json()).toMatchObject(busy);
    await t.call(closeAssistantTerminalOp, { id, terminalId: terminal.body.id });
    const release = t.app.services.assistant.development.acquireWrite(project.repoPath);
    try {
      expect.soft((await t.call(trialPreviewOp, { projectId })).raw.json()).toMatchObject(busy);
      expect((await t.call(startPreviewOp, { taskId: task.id })).status).toBe(200);
    } finally {
      release();
    }
    expect((await t.call(trialPreviewOp, { projectId })).status).toBe(200);
    await t.call(updateProjectOp, { id: projectId, preview: { ...PREVIEW, command: 'node -e "process.exit(1)"' } });
    expect((await t.call(trialPreviewOp, { projectId })).status).toBe(502);
    t.app.services.assistant.development.acquireWrite(project.repoPath)();
  });

  it('试运行在主工作区启动一次，就绪后停止', async () => {
    t = await createTestApp();
    const { project } = await taskWithWorktree();

    const { status, body: trial } = await t.call(trialPreviewOp, { projectId: project.id });
    expect(status).toBe(200);
    expect(trial.logTail).toContain('listening');
    await refuses(trial.url);
  });
});
