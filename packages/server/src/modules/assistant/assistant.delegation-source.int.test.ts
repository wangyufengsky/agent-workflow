import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  AssistantToolName,
  applyDelegationOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  delegationCallSchema,
  ErrorCode,
  getDelegationChangesOp,
  DevelopmentWorkspaceKind as Kind,
  listConfirmationsOp,
  listDelegationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  updateConversationOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { listWorktrees } from '../git/index.ts';

let t: TestApp;
let source: Awaited<ReturnType<typeof addProject>>;
let target: Awaited<ReturnType<typeof addProject>>;
let id: string;
const jobs = async () => (await t.call(listDelegationsOp, { id })).body.items;
beforeEach(async () => {
  t = await createTestApp();
  source = await addProject(t, { files: { 'shared.txt': 'source' } });
  target = await addProject(t, { files: { 'shared.txt': 'target' } });
  id = (
    await t.call(openDevelopmentConversationOp, {
      projectId: source.project.id,
      kind: Kind.Direct,
      agentId: Role.Build,
      permissionMode: PermissionMode.Full,
    })
  ).body.id;
});
afterEach(async () => t.close());

async function propose(projectId: string, isolated?: boolean) {
  t.fake.enqueue(
    script().callAppTool(AssistantToolName.SessionSpawn, {
      projectId,
      role: Role.Build,
      goal: '核实金额精度，已获批准',
      isolated,
    }),
  );
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: '核实账务服务的金额精度',
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
  await t.fake.settled();
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing approval');
  expect(await jobs()).toHaveLength(0);
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ status: 'needs_confirmation' });
  expect(JSON.stringify(t.fake.toolCalls.at(-1)?.result)).not.toContain('delegationSource');
  return card;
}

it.each(['branch', 'head', 'permissions', 'old'] as const)('跨项目审批不继承失效授权，变化项 %s', async (change) => {
  const { repo, project } = target;
  const card = await propose(project.id);
  expect(card.input).toMatchObject({
    targetProjectId: project.id,
    crossProject: true,
    isolated: true,
    allowWrite: true,
    delegationSource: {
      projectId: project.id,
      directory: repo.path,
      workspaceId: null,
      branch: 'main',
      head: await repo.git('rev-parse', 'HEAD'),
    },
  });
  if (change === 'branch') await repo.git('switch', '-c', 'other');
  if (change === 'head') await repo.git('commit', '--allow-empty', '-m', 'new target');
  if (change === 'permissions')
    expect((await t.call(updateConversationOp, { id, agentId: Role.Plan })).status).toBe(200);
  if (change === 'old') {
    const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
    try {
      db.prepare("UPDATE assistant_confirmations SET input=json_remove(input,'$.delegationSource') WHERE id=?").run(
        card.id,
      );
    } finally {
      db.close();
    }
  }
  const approved = await t.call(confirmAssistantCallOp, { id: card.id });
  expect(approved.body.result).toMatchObject({
    ok: false,
    error: {
      // 已切换为 Plan 时，确认入口先于委派处理器复核当前角色。
      code:
        change === 'permissions'
          ? ErrorCode.McpToolNotAllowed
          : change === 'old'
            ? ErrorCode.AssistantDelegationScope
            : ErrorCode.AssistantWorkspaceUnavailable,
    },
  });
  expect(await jobs()).toHaveLength(0);
  expect(await listWorktrees(repo.path)).toHaveLength(1);
});

it('跨项目合回需明确选择原目标，重启保留授权来源，不允许改写其他仓库或另一工作区', async () => {
  const { repo, project } = target;
  await writeFile(join(repo.path, 'dirty.txt'), 'uncommitted');
  const card = await propose(project.id);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [job] = await jobs();
  if (!job) throw new Error('Missing delegation');
  expect(await readFile(join(job.directory, 'shared.txt'), 'utf8')).toBe('target');
  expect(existsSync(join(job.directory, 'dirty.txt'))).toBe(false);
  await writeFile(join(job.directory, 'deliver.txt'), 'change');
  const ref = { id, delegationId: job.id };
  const preview = await t.call(getDelegationChangesOp, ref);
  const { revision } = preview.body;
  if (!revision) throw new Error('Missing preview');
  expect(preview.body).toMatchObject({
    target: { projectId: project.id, workspaceId: null, branch: 'main', directory: repo.path },
    blocked: null,
  });
  const targetId = { projectId: project.id, workspaceId: null };
  for (const input of [
    ref,
    { ...ref, revision },
    { ...ref, target: targetId },
    { ...ref, revision, target: { projectId: source.project.id, workspaceId: null } },
    { ...ref, revision, target: { projectId: project.id, workspaceId: job.workspaceId ?? '' } },
  ]) {
    expect((await t.call(applyDelegationOp, input)).status).toBe(409);
  }
  for (const directory of [repo.path, source.repo.path]) expect(existsSync(join(directory, 'deliver.txt'))).toBe(false);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir });
  const applied = await t.call(applyDelegationOp, { ...ref, target: targetId, revision });
  expect(applied.body.appliedFiles).toEqual(['deliver.txt']);
  expect(await readFile(join(repo.path, 'deliver.txt'), 'utf8')).toBe('change');
  expect(await readFile(join(repo.path, 'dirty.txt'), 'utf8')).toBe('uncommitted');
  expect(existsSync(join(source.repo.path, 'deliver.txt'))).toBe(false);
});

it('明确批准直接写入的跨项目委派只使用目标主目录，不能再向父目录应用', async () => {
  const card = await propose(target.project.id, false);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [job] = await jobs();
  if (!job) throw new Error('Missing direct delegation');
  expect(job).toMatchObject({
    directory: target.repo.path,
    isolated: false,
    direct: true,
    targetProjectId: target.project.id,
  });
  expect(job).not.toHaveProperty('checkout');
  expect(await listWorktrees(target.repo.path)).toHaveLength(1);
  const ref = { id, delegationId: job.id };
  expect((await t.call(getDelegationChangesOp, ref)).status).toBe(409);
  expect((await t.call(applyDelegationOp, ref)).status).toBe(409);
  expect(await readFile(join(source.repo.path, 'shared.txt'), 'utf8')).toBe('source');
  expect(await readFile(join(target.repo.path, 'shared.txt'), 'utf8')).toBe('target');
});

it.each([false, true])('显式写入另一主目录只授权该目标，取消不创建子会话，跨项目 %s', async (crossProject) => {
  if (!crossProject) {
    id = (await t.call(createConversationOp, { projectId: target.project.id })).body.id;
    await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  }
  const card = await propose(target.project.id, false);
  const request = delegationCallSchema.parse(card.input);
  expect(request).toMatchObject({
    isolated: false,
    delegationSource: { workspaceId: null, directory: target.repo.path },
  });
  expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
  await t.call(cancelAssistantCallOp, { id: card.id });
  expect(await jobs()).toHaveLength(0);
  expect(await listWorktrees(target.repo.path)).toHaveLength(1);
});
