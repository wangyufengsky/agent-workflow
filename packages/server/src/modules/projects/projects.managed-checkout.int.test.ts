import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  cancelTaskOp,
  createConversationOp,
  createInitiativeOp,
  createTaskOp,
  deliverTaskOp,
  discoverSkillsOp,
  ErrorCode,
  getAgentsMdOp,
  getEnvironmentOp,
  getProjectModulesOp,
  getProjectOp,
  getProjectRuntimeCheckOp,
  getTaskOp,
  listDevelopmentWorkspacesOp,
  nodeDiffOp,
  openDevelopmentConversationOp,
  previewSkillOp,
  readWorkspaceFileOp,
  snapshotProjectFileOp,
  startProjectRuntimeCheckOp,
  TeamPeriod,
  taskDiffOp,
  teamSummaryOp,
  trialPreviewOp,
  trustDevelopmentProjectOp,
  updateProjectOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { addProject, taskInReview, workflowId } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});

function oldAlias(id: string, directory: string) {
  // 模拟升级前把另一个项目的受管工作树登记成项目。新项目注册已拒绝这种路径。
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE projects SET repo_path=? WHERE id=?').run(directory, id);
}

const blocked = { error: { code: ErrorCode.AssistantWorkspaceUnavailable } };

it('旧别名不能成为项目文件、Skill、团队统计、模块和项目约定的新来源', async () => {
  const { main, a, b } = await threeCheckouts(t);
  const {
    project: { id },
  } = await addProject(t);
  await main.git('remote', 'add', 'origin', 'https://github.com/example/managed-only.git');
  const location = '.agents/skills/local-case';
  await mkdir(join(b.directory, location), { recursive: true });
  await writeFile(join(b.directory, location, 'SKILL.md'), '---\nname: local-case\ndescription: Local only\n---\nWB');
  const initial = await b.snapshot();
  oldAlias(id, b.directory);
  const details = await t.call(getProjectOp, { id });
  expect.soft(details.body).toMatchObject({ id, currentBranch: null, inferredHosting: null });
  const reads = [
    await t.call(snapshotProjectFileOp, { projectId: id, path: 'marker.txt' }),
    await t.call(discoverSkillsOp, { projectId: id }),
    await t.call(previewSkillOp, { input: { projectId: id, location } }),
    await t.call(teamSummaryOp, { id, period: TeamPeriod.Last30Days }),
    await t.call(getProjectModulesOp, { id }),
    await t.call(getAgentsMdOp, { id }),
    await t.call(updateProjectOp, { id, defaultBranch: 'main' }),
  ];
  for (const read of reads) expect.soft(read.raw.json()).toMatchObject(blocked);
  expect(await main.snapshot()).toEqual(main.initial);
  expect(await a.snapshot()).toEqual(a.initial);
  expect(await b.snapshot()).toEqual(initial);
});

it('旧别名不能让会话浏览其他工作树、读取开工基线或将目录交给模型发现', async () => {
  const { b } = await threeCheckouts(t);
  const {
    project: { id: projectId },
  } = await addProject(t);
  const { body: past } = await t.call(openDevelopmentConversationOp, { projectId, kind: 'direct' });
  if (!past.workspace) throw new Error('Missing direct workspace');
  oldAlias(projectId, b.directory);
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare(
    'UPDATE assistant_workspaces SET directory=?, repo_path=?, identity=(SELECT identity FROM assistant_workspaces WHERE id=?) WHERE id=?',
  ).run(b.directory, b.directory, b.workspace.id, past.workspace.id);
  const { id } = (await t.call(createConversationOp, { projectId })).body;
  const model = { providerId: 'managed-only', modelId: 'project', name: 'Workspace', contextLimit: null };
  t.fake.projectModels.set(b.directory, [model]);
  const browse = await t.call(readWorkspaceFileOp, { id, projectId, path: 'marker.txt' });
  expect.soft(browse.raw.json()).toMatchObject(blocked);
  const direct = await t.call(readWorkspaceFileOp, { id: past.id, workspaceId: past.workspace.id, path: 'marker.txt' });
  expect.soft(direct.raw.json()).toMatchObject(blocked);
  const grant = await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
  expect.soft(grant.status).toBe(409);
  expect((await t.call(trustDevelopmentProjectOp, { projectId, trusted: false })).status).toBe(204);
  const listing = await t.call(listDevelopmentWorkspacesOp, { projectId });
  expect.soft(listing.raw.json()).toMatchObject(blocked);
  const environment = (await t.call(getEnvironmentOp, {})).body;
  expect.soft(environment.models.available.some((m) => m.providerId === model.providerId)).toBe(false);
  await expect(
    t.app.services.assistant.suggestDevelopment(id, {
      requirement: '验证来源',
      recommendation: 'direct',
      reason: '只检查本次操作目录',
    }),
  ).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
});

it('旧项目的已保存成果仍可查看，不能经旧别名读取仓库提交或将任务交给另一工作树', async () => {
  const { project, repo } = await addProject(t);
  const previous = await taskInReview(t, project.id, { 'first.txt': 'recorded\n' });
  const done = await t.call(deliverTaskOp, { id: previous.id, strategy: 'squash' });
  expect(done.body.status).toBe('completed');
  const task = await taskInReview(t, project.id, { 'fix.txt': 'from-task\n' });
  const [locate, fix] = task.nodes;
  if (!locate || !fix) throw new Error('Missing review nodes');
  const { body: other } = await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: 'isolated' });
  const target = other.workspace;
  if (!target?.branch) throw new Error('Missing isolated workspace');
  const head = await repo.git('rev-parse', target.branch);
  oldAlias(project.id, target.directory);
  const stored = (await t.call(getTaskOp, { id: previous.id })).body;
  expect(stored.result).toEqual(done.body.result);
  expect(stored.lastDelivery).toEqual(done.body.lastDelivery);
  const deliveredDiff = await t.call(taskDiffOp, { id: previous.id });
  expect.soft(deliveredDiff.raw.json()).toMatchObject(blocked);
  expect((await t.call(getTaskOp, { id: task.id })).body.result).toEqual(task.result);
  expect((await t.call(taskDiffOp, { id: task.id })).body.files).toMatchObject([{ path: 'fix.txt' }]);
  expect((await t.call(nodeDiffOp, { id: task.id, nodeId: locate.id })).body).toEqual({ base: null, files: [] });
  const read = await t.call(nodeDiffOp, { id: task.id, nodeId: fix.id });
  expect.soft(read.raw.json()).toMatchObject(blocked);
  const merge = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash', targetBranch: target.branch });
  expect.soft(merge.raw.json()).toMatchObject(blocked);
  expect.soft(await repo.git('rev-parse', target.branch)).toBe(head);
  expect.soft(existsSync(join(target.directory, 'fix.txt'))).toBe(false);
});

it('旧别名的环境检查历史仍可读，不能在其他工作树执行项目预览、试运行或创建任务', async () => {
  const { main, a, b } = await threeCheckouts(t);
  const {
    project: { id },
  } = await addProject(t);
  const { body: config } = await t.call(updateProjectOp, {
    id,
    preview: {
      command: `node -e "require('node:fs').writeFileSync('preview-started.txt','started');process.exit(1)"`,
      setupCommand: null,
      readyPath: '/',
      pages: ['/'],
      extraOrigins: [],
    },
  });
  const request = { id, branch: 'main', configVersion: config.updatedAt, runCommand: false, runPreview: false };
  expect((await t.call(startProjectRuntimeCheckOp, request)).status).toBe(200);
  await vi.waitFor(
    async () => expect((await t.call(getProjectRuntimeCheckOp, { id })).body?.status).toBe('completed'),
    { timeout: 10000 },
  );
  const historical = (await t.call(getProjectRuntimeCheckOp, { id })).body;
  oldAlias(id, b.directory);
  const run = await t.call(trialPreviewOp, { projectId: id });
  expect.soft(run.raw.json()).toMatchObject(blocked);
  expect.soft(existsSync(join(b.directory, 'preview-started.txt'))).toBe(false);
  const check = await t.call(startProjectRuntimeCheckOp, request);
  expect.soft(check.raw.json()).toMatchObject(blocked);
  const task = await t.call(createTaskOp, {
    projectId: id,
    workflowId: await workflowId(t, 'bugfix'),
    requirement: '验证来源',
    start: false,
  });
  expect.soft(task.raw.json()).toMatchObject(blocked);
  const initiative = await t.call(createInitiativeOp, {
    projectId: id,
    requirement: '验证分期来源',
    baseBranch: 'main',
  });
  expect.soft(initiative.raw.json()).toMatchObject(blocked);
  expect.soft((await t.call(getProjectRuntimeCheckOp, { id })).body).toEqual(historical);
  expect.soft(t.fake.prompts).toHaveLength(0);
  expect(await main.snapshot()).toEqual(main.initial);
  expect(await a.snapshot()).toEqual(a.initial);
  expect(await b.snapshot()).toEqual(b.initial);
});

it('任务工作树只接受所属任务的文件引用，释放后旧别名仍能打开保存的项目设置', async () => {
  const { project } = await addProject(t);
  const task = await taskInReview(t, project.id, { 'test.txt': 'task-only' });
  const path = task.git.worktreePath;
  if (!path) throw new Error('Missing task worktree');
  const other = await addProject(t);
  const id = other.project.id;
  oldAlias(id, path);
  const foreign = await t.call(snapshotProjectFileOp, { projectId: id, path: 'test.txt' });
  expect(foreign.raw.json()).toMatchObject(blocked);
  const own = await t.call(snapshotProjectFileOp, { projectId: project.id, taskId: task.id, path: 'test.txt' });
  expect(own.body).toMatchObject({ origin: { projectId: project.id, taskId: task.id, path: 'test.txt' } });
  await t.call(cancelTaskOp, { id: task.id });
  expect(existsSync(path)).toBe(false);
  const details = await t.call(getProjectOp, { id });
  expect(details.body).toMatchObject({ id, name: other.project.name, currentBranch: null, inferredHosting: null });
});
