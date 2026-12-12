import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  getAssistantHistoryOp,
  getTaskOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  previewAssistantHistoryOp,
  releaseDevelopmentWorkspaceOp,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  startTaskOp,
  TaskStatus,
  TranscriptEntryKind,
  transferTargetOp,
  transferTaskOp,
  undoAssistantTurnOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { listWorktrees } from '../git/index.ts';

const context = { page: AssistantPage.Home, params: {} } as const;
const file = 'report.txt';

async function generateReport(t: TestApp, id: string) {
  const name = 'branch-report';
  const path = 'scripts/report.cjs';
  const data = Buffer.from(`
const fs = require('node:fs');
const {join} = require('node:path');
const demo = fs.readFileSync(join(process.env.AW_WORK_DIR, 'demo.txt'), 'utf8');
fs.writeFileSync(join(process.env.AW_OUTPUT_DIR, 'report.txt'), 'report: ' + demo);
`).toString('base64');
  const { body: skill } = await t.call(createSkillOp, {
    source: `---\nname: ${name}\ndescription: Branch report\n---\nRun the report script.`,
    files: [{ path, data }],
  });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, { name, path, action: 'run', interpreter: 'node' }));
  const approval = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.length === 1,
  );
  expect(
    (await t.call(sendAssistantMessageOp, { id, context, text: '生成分支报告', skillIds: [skill.id] })).status,
  ).toBe(200);
  const permission = (await approval).pendingPermissions[0];
  if (!permission) throw new Error('Missing script approval');
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: permission.permissionId,
    reply: PermissionDecision.Once,
  });
  await done;
  const download = await t.request({ method: 'GET', url: `/assistant/conversations/${id}/files/raw?path=${file}` });
  expect(download.statusCode).toBe(200);
  expect(download.body).toBe('report: feature-demo');
}

async function undoEdit(t: TestApp, id: string) {
  // FakeOpencode 不加载编辑插件，在实际写入前后送入同一会话的编辑事件。
  const prompt = t.fake.prompt.bind(t.fake);
  vi.spyOn(t.fake, 'prompt').mockImplementationOnce(async (input) => {
    const { sessionId, directory } = input;
    const edit = { sessionId, directory, callId: 'edit-demo', paths: ['demo.txt'] };
    const { developmentHistory } = t.app.services.assistant;
    await developmentHistory.edit(id, { ...edit, phase: 'before' });
    await writeFile(join(directory, 'demo.txt'), 'edited');
    await developmentHistory.edit(id, { ...edit, phase: 'after' });
    return prompt(input);
  });
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, { id, context, text: '改写示例内容' });
  await done;
  const turn = (await t.call(getAssistantHistoryOp, { id })).body.turns.at(-1);
  if (!turn?.changed) throw new Error('Expected change in the second turn');
  const input = { id, turnId: turn.turnId };
  const { body: preview } = await t.call(previewAssistantHistoryOp, { ...input, redo: false });
  expect((await t.call(undoAssistantTurnOp, { ...input, revision: preview.revision })).status).toBe(200);
}

async function startFromReport(t: TestApp, id: string, projectId: string, head: string) {
  const target = { projectId, workflowId: await workflowId(t, 'bugfix') };
  const { body: preview } = await t.call(transferTargetOp, { id, ...target });
  expect(preview.commit).toBe(head);
  expect(preview.changes).toContain('personal.txt');
  const entry = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  if (!entry) throw new Error('Expected the original report request');
  const task = await t.call(transferTaskOp, {
    source: {
      id,
      seq: entry.seq,
      requestId: 'from-report',
      revision: preview.revision,
      workspaceFiles: [],
      skills: [],
    },
    task: { ...target, requirement: '核对分支上的报告', start: false },
  });
  expect(task.status, task.raw.body).toBe(201);
  t.fake.enqueue(script().hang(), { directory: `/${task.body.key}` });
  const ready = taskReaches(t, TaskStatus.Running);
  expect((await t.call(startTaskOp, { id: task.body.id })).status).toBe(200);
  await ready;
  const { git } = (await t.call(getTaskOp, { id: task.body.id })).body;
  expect(git.baseCommit).toBe(head);
  if (!git.worktreePath) throw new Error('Missing task worktree');
  expect(await readFile(join(git.worktreePath, 'demo.txt'), 'utf8')).toBe('feature-demo');
  expect(existsSync(join(git.worktreePath, 'personal.txt'))).toBe(false);
  return git.worktreePath;
}

it('切分支、生成报告、撤销、转任务并交接到隔离目录，保留原件、暂存内容和任务工作树', async () => {
  const t = await createTestApp();
  try {
    const { project, repo } = await addProject(t, { files: { [file]: 'USER-REPORT' }, checkCommand: null });
    const projectId = project.id;
    const {
      body: { id },
    } = await t.call(openDevelopmentConversationOp, {
      projectId,
      agentId: DevelopmentRole.Build,
      kind: DevelopmentWorkspaceKind.Direct,
      permissionMode: PermissionMode.Ask,
    });
    await repo.git('checkout', '-b', 'feature-demo');
    await writeFile(join(repo.path, 'demo.txt'), 'feature-demo');
    await repo.git('add', 'demo.txt');
    await repo.git('commit', '-m', 'add demo');
    const head = (await repo.git('rev-parse', 'HEAD')).trim();
    await writeFile(join(repo.path, 'personal.txt'), '本地草稿');
    await repo.git('add', 'personal.txt');
    const index = await repo.git('ls-files', '--stage');
    await generateReport(t, id);
    await undoEdit(t, id);
    expect(await readFile(join(repo.path, 'demo.txt'), 'utf8')).toBe('feature-demo');
    const taskPath = await startFromReport(t, id, projectId, head);
    const { body: next } = await t.call(openDevelopmentConversationOp, {
      projectId,
      sourceId: id,
      carryContext: true,
      kind: DevelopmentWorkspaceKind.Isolated,
    });
    if (!next.workspace) throw new Error('Missing isolated workspace');
    const terminal = (await t.call(createAssistantTerminalOp, { id: next.id })).body;
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === next.id && !c.busy);
    await t.call(sendAssistantMessageOp, { id: next.id, text: '接着核对', context });
    await done;
    const request = t.fake.prompts.find((p) => p.directory === next.workspace?.directory);
    expect(request?.text).toContain('生成分支报告');
    expect(request?.text).not.toContain('改写示例内容');
    expect((await t.call(closeAssistantTerminalOp, { id: next.id, terminalId: terminal.id })).status).toBe(204);
    expect((await t.call(releaseDevelopmentWorkspaceOp, { id: next.workspace.id })).status).toBe(204);
    expect(existsSync(next.workspace.directory)).toBe(false);
    expect((await listWorktrees(repo.path)).map((tree) => tree.path).sort()).toEqual([repo.path, taskPath].sort());
    expect(await repo.git('ls-files', '--stage')).toBe(index);
    expect(await readFile(join(repo.path, file), 'utf8')).toBe('USER-REPORT');
    expect(await readFile(join(repo.path, 'personal.txt'), 'utf8')).toBe('本地草稿');
    expect(await readFile(t.app.services.assistant.fileOf(id, file), 'utf8')).toBe('report: feature-demo');
  } finally {
    await t.close();
  }
});
