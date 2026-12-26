import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantPage,
  abortAssistantOp,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteSkillOp,
  ErrorCode,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  RECALL_PAGE_MAX_CHARS,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  setProjectSkillBindingOp,
  setSkillScopeOp,
  setTaskPermissionModeOp,
  startTaskOp,
  TaskStatus,
  TranscriptSystemEvent,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, finalVerify, planArgs, taskReaches } from '../../../test/helpers/tasks.ts';

const name = 'make-report';
const source = '---\nname: make-report\ndescription: Build reports\n---\nUse the audited template.';
const run = { name, action: 'run', interpreter: 'node', path: 'scripts/build.cjs', args: ['中文 资料'] };
function files(marker: string) {
  return [
    { path: 'references/value.txt', data: Buffer.from(marker).toString('base64') },
    { path: 'assets/template.bin', data: Buffer.from([0, 255, 17]).toString('base64') },
    {
      path: run.path,
      data: Buffer.from(`
const fs=require('node:fs')
const result=fs.readFileSync('references/value.txt','utf8')+':'+fs.readFileSync('assets/template.bin').toString('hex')+':'+process.argv[2]
fs.writeFileSync('references/value.txt','edited copy')
fs.writeFileSync(require('node:path').join(process.env.AW_OUTPUT_DIR,'report.txt'),result)
console.log(result)
`).toString('base64'),
    },
  ];
}
let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});
const message = (id: string) => ({ id, context: { page: AssistantPage.Home, params: {} }, text: '生成报告' });
const idle = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
const request = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && c.pendingPermissions.length === 1);

it('指令和配套文件分别给出可直接续读的参数，指令偏移不计 YAML 头', async () => {
  const prefix = '甲'.repeat(RECALL_PAGE_MAX_CHARS);
  const { body: skill } = await t.call(createSkillOp, {
    source: source.replace('Use the audited template.', `${prefix}指令结尾`),
    files: files(`${prefix}资料结尾`),
  });
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  const load = { action: 'load', name };
  const read = { action: 'read', name, path: 'references/value.txt' };
  const offset = RECALL_PAGE_MAX_CHARS;
  t.fake.enqueue(
    script()
      .callAppTool(McpToolName.UserSkill, load)
      .callAppTool(McpToolName.UserSkill, { ...load, offset })
      .callAppTool(McpToolName.UserSkill, read)
      .callAppTool(McpToolName.UserSkill, { ...read, offset }),
  );
  const done = idle(id);
  await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  await done;
  const pages = t.fake.toolCalls.map((call) => call.result);
  expect(pages).toMatchObject([
    { nextOffset: offset, totalChars: prefix.length + '指令结尾'.length, nextCall: { ...load, offset } },
    { content: '指令结尾' },
    { nextOffset: offset, totalChars: prefix.length + '资料结尾'.length, nextCall: { ...read, offset } },
    { content: '资料结尾' },
  ]);
  for (const last of [pages[1], pages[3]]) {
    expect(last).not.toHaveProperty('nextOffset');
    expect(last).not.toHaveProperty('nextCall');
    expect(last).not.toHaveProperty('totalChars');
  }
});

it('自动 Skill 先展示说明，审批期间改版和删除仍运行本轮副本，另一轮无法调用', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('original') });
  await t.call(setSkillScopeOp, { id: skill.id, assistantEnabled: true, assistantAuto: true, bindings: [] });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  t.fake.enqueue(
    script()
      .callAppTool(McpToolName.UserSkill, { action: 'load', name })
      .callAppTool(McpToolName.UserSkill, { action: 'read', name, path: 'references/value.txt' })
      .callAppTool(McpToolName.UserSkill, run),
  );
  const asked = request(id);
  await t.call(sendAssistantMessageOp, message(id));
  const approval = (await asked).pendingPermissions[0];
  if (!approval) throw new Error('Expected script request');
  expect(approval.patterns.join(' ')).toContain('scripts/build.cjs');
  expect(t.app.services.assistant.transcript(id, 0).entries).toContainEqual(
    expect.objectContaining({
      kind: 'permission',
      data: expect.objectContaining({ permissionId: approval.permissionId }),
    }),
  );
  expect(t.fake.prompts.at(-1)?.text).toContain('Build reports');
  expect(t.fake.prompts.at(-1)?.text).not.toContain('Use the audited template');
  expect(t.fake.prompts.at(-1)?.system).not.toContain('Build reports');
  expect(t.fake.prompts.at(-1)?.system).not.toContain('Use the audited template');
  expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
    { version: 1, content: 'Use the audited template.' },
    { content: 'original' },
  ]);
  expect(
    t.app.services.assistant
      .transcript(id, 0)
      .entries.filter((e) => 'event' in e.data && e.data.event === TranscriptSystemEvent.SkillLoaded),
  ).toHaveLength(1);
  expect(t.app.services.assistant.transcript(id, 0).entries).toContainEqual(
    expect.objectContaining({
      kind: 'system',
      data: expect.objectContaining({
        event: TranscriptSystemEvent.SkillLoaded,
        skill: { id: skill.id, name, version: 1 },
      }),
    }),
  );
  expect((await t.call(updateSkillOp, { id: skill.id, source, files: files('later') })).body.version).toBe(2);
  await t.call(deleteSkillOp, { id: skill.id });
  const done = idle(id);
  await t.call(replyAssistantPermissionOp, { id, permissionId: approval.permissionId, reply: PermissionDecision.Once });
  await done;
  expect(readFileSync(t.app.services.assistant.fileOf(id, 'report.txt'), 'utf8')).toBe('original:00ff11:中文 资料');
  expect(t.app.services.assistant.transcript(id, 0).entries).toContainEqual(
    expect.objectContaining({ kind: 'attachment', data: { path: 'report.txt' } }),
  );
  expect(readFileSync(join(t.dataDir, 'skills', skill.id, '1', 'references', 'value.txt'), 'utf8')).toBe('original');
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run));
  const ended = idle(id);
  await t.call(sendAssistantMessageOp, message(id));
  await ended;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
});
it('手选和自动候选只加载一次，用户拒绝后不产生文件', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('never') });
  await t.call(setSkillScopeOp, { id: skill.id, assistantEnabled: true, assistantAuto: true, bindings: [] });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  t.fake.enqueue(
    script().callAppTool(McpToolName.UserSkill, { action: 'list' }).callAppTool(McpToolName.UserSkill, run),
  );
  const asked = request(id);
  await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  const approval = (await asked).pendingPermissions[0];
  if (!approval) throw new Error('Expected script request');
  expect(t.fake.toolCalls.at(-1)?.result).toEqual({ skills: [{ name, version: 1, description: 'Build reports' }] });
  const done = idle(id);
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: approval.permissionId,
    reply: PermissionDecision.Reject,
  });
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(existsSync(join(t.app.services.assistant.filesDir(id), 'report.txt'))).toBe(false);
});
it('绑定任务重启后仍读取并执行已删除的原版本', async () => {
  const { project } = await addProject(t);
  const { body: skill } = await t.call(createSkillOp, { source, files: files('task') });
  await t.call(setProjectSkillBindingOp, {
    projectId: project.id,
    workflowKey: ARTIFACT_WORKFLOW_KEY,
    skillIds: [skill.id],
  });
  const task = await createTask(t, { projectId: project.id, workflow: ARTIFACT_WORKFLOW_KEY, start: false });
  await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: PermissionMode.Full });
  await t.call(deleteSkillOp, { id: skill.id });
  await t.close();
  t = await createTestApp({ dataDir: t.dataDir });
  t.fake.enqueue(
    script()
      .callTool(McpToolName.UserSkill, run)
      .callTool('write_task_text', { file: 'report.md', text: '# 结果' })
      .callTool('submit_result', { summary: '报告' }),
    { title: '生成首版产物' },
  );
  const review = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await review;
  expect(t.fake.toolCalls.find((c) => c.name === McpToolName.UserSkill)?.result).toMatchObject({
    version: 1,
    stdout: 'task:00ff11:中文 资料',
  });
});

it('同一会话记住对同一个版本和参数的允许，更新后重新显示可读的审批卡', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('first') });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const send = () => t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run).callAppTool(McpToolName.UserSkill, run));
  const asked = request(id);
  await send();
  const [approval] = (await asked).pendingPermissions;
  if (!approval) throw new Error('Missing approval');
  expect(approval.patterns.join(' ')).not.toContain(skill.id);
  const done = idle(id);
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: approval.permissionId,
    reply: PermissionDecision.Always,
  });
  await done;
  expect(t.fake.toolCalls.map((c) => c.isError)).toEqual([false, false]);
  await t.call(updateSkillOp, { id: skill.id, source, files: files('second') });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run));
  const again = request(id);
  await send();
  const [second] = (await again).pendingPermissions;
  if (!second) throw new Error('Expected new approval');
  expect(second.patterns[0]).toContain('v2');
  const finished = idle(id);
  await t.call(replyAssistantPermissionOp, { id, permissionId: second.permissionId, reply: PermissionDecision.Reject });
  await finished;
  expect(readFileSync(t.app.services.assistant.fileOf(id, 'report.txt'), 'utf8')).toContain('first:');
});

it('脚本依赖缺失时返回具体解释器和失败原因', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('missing') });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, { ...run, interpreter: 'aw-nonexistent-interpreter' }));
  const done = idle(id);
  await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({
    code: ErrorCode.SkillInvalid,
    details: {
      interpreter: 'aw-nonexistent-interpreter',
      path: run.path,
      // Windows 下由 cmd.exe 报告找不到命令，同时核对退出码和标准错误中的解释器名。
      ...(process.platform === 'win32'
        ? {
            reason: expect.stringMatching(/^Command failed with exit code 1: aw-nonexistent-interpreter /u),
            stderr: expect.stringContaining('aw-nonexistent-interpreter'),
          }
        : { reason: expect.stringContaining('ENOENT') }),
    },
  });
});

it('停止等待中的助手脚本使审批立即失效，之后可以继续对话', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('cancelled') });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run));
  const asked = request(id);
  await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  const [pending] = (await asked).pendingPermissions;
  if (!pending) throw new Error('Expected pending script');
  const stopped = idle(id);
  await t.call(abortAssistantOp, { id });
  expect((await stopped).pendingPermissions).toEqual([]);
  await t.fake.settled();
  expect(
    (
      await t.call(replyAssistantPermissionOp, {
        id,
        permissionId: pending.permissionId,
        reply: PermissionDecision.Once,
      })
    ).status,
  ).toBe(404);
  expect(existsSync(join(t.app.services.assistant.filesDir(id), 'report.txt'))).toBe(false);
  t.fake.enqueue(script().text('继续处理'));
  const done = idle(id);
  await t.call(sendAssistantMessageOp, message(id));
  await done;
});

it('只读规划角色能读绑定资料，无法通过完全访问的任务执行脚本', async () => {
  const { project } = await addProject(t);
  const { body: skill } = await t.call(createSkillOp, { source, files: files('plan') });
  await t.call(setProjectSkillBindingOp, { projectId: project.id, workflowKey: 'feature', skillIds: [skill.id] });
  const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
  await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(
    script()
      .callTool(McpToolName.UserSkill, { action: 'read', name, path: 'references/value.txt' })
      .callTool(McpToolName.UserSkill, run)
      .callTool('submit_plan', planArgs([{ key: 'impl' }, finalVerify(['impl'])])),
    { agent: 'aw-planner' },
  );
  const planned = taskReaches(t, 'running');
  await t.call(startTaskOp, { id: task.id });
  await planned;
  expect(t.fake.toolCalls.filter((c) => c.name === McpToolName.UserSkill).map((c) => c.result)).toMatchObject([
    { content: 'plan' },
    { code: ErrorCode.McpToolNotAllowed },
  ]);
});

it('脚本能用已配置的开发环境，但不会继承桌面 API 令牌', async () => {
  await t.close();
  t = await createTestApp({
    env: { ...process.env, AW_API_TOKEN: 'synthetic-only', AW_DAILY_TOOL_HOME: 'script-environment' },
  });
  const envScript = "console.log([process.env.AW_DAILY_TOOL_HOME,Boolean(process.env.AW_API_TOKEN)].join(':'))";
  const { body: skill } = await t.call(createSkillOp, {
    source,
    files: [{ path: run.path, data: Buffer.from(envScript).toString('base64') }],
  });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run));
  const done = idle(id);
  await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ stdout: 'script-environment:false' });
});

it('下一轮重写同名报告时，在新回复中也能直接取走更新结果', async () => {
  const { body: skill } = await t.call(createSkillOp, { source, files: files('updated') });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  for (const value of ['初稿', '完整修订稿']) {
    t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, { ...run, args: [value] }));
    const done = idle(id);
    await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
    await done;
  }
  expect(readFileSync(t.app.services.assistant.fileOf(id, 'report.txt'), 'utf8')).toContain('完整修订稿');
  expect(t.app.services.assistant.transcript(id, 0).entries.filter((e) => e.kind === 'attachment')).toHaveLength(2);
});

it.each([DevelopmentWorkspaceKind.Direct, DevelopmentWorkspaceKind.Isolated])(
  '开发对话的 Skill 保留仓库原文件并将同名报告送到会话（%s）',
  async (kind) => {
    const { project, repo } = await addProject(t, { files: { 'report.txt': 'USER-REPORT' } });
    const {
      body: { id, workspace },
    } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind,
      agentId: DevelopmentRole.Build,
      permissionMode: PermissionMode.Ask,
    });
    if (!workspace) throw new Error('Missing development workspace');
    writeFileSync(join(workspace.directory, 'input.txt'), kind);
    const sourceCode = `
      const fs = require('node:fs'), path = require('node:path');
      const text = fs.readFileSync(path.join(process.env.AW_WORK_DIR, 'input.txt'), 'utf8');
      fs.writeFileSync(path.join(process.env.AW_OUTPUT_DIR, 'report.txt'), text + ':' + fs.readFileSync('template.txt', 'utf8'));
    `;
    const { body: skill } = await t.call(createSkillOp, {
      source,
      files: [
        { path: run.path, data: Buffer.from(sourceCode).toString('base64') },
        { path: 'template.txt', data: Buffer.from('报告').toString('base64') },
      ],
    });
    t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, run));
    const asked = request(id);
    await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
    const approval = (await asked).pendingPermissions[0];
    if (!approval) throw new Error('Missing permission');
    const done = idle(id);
    await t.call(replyAssistantPermissionOp, {
      id,
      permissionId: approval.permissionId,
      reply: PermissionDecision.Once,
    });
    await done;
    const conversation = t.app.services.assistant;
    const output = conversation.filesDir(id);
    expect({
      project: readFileSync(join(repo.path, 'report.txt'), 'utf8'),
      working: readFileSync(join(workspace.directory, 'report.txt'), 'utf8'),
      inFiles: existsSync(join(output, 'report.txt')),
      attachment: conversation
        .transcript(id, 0)
        .entries.some((e) => e.kind === 'attachment' && e.data.path === 'report.txt'),
    }).toEqual({ project: 'USER-REPORT', working: 'USER-REPORT', inFiles: true, attachment: true });
    expect(t.fake.prompts.at(-1)?.directory).toBe(workspace.directory);
    expect(approval.patterns.join(' ')).toContain(output);
    expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ outputDirectory: output });
    const download = await t.request({
      method: 'GET',
      url: `/assistant/conversations/${id}/files/raw?path=report.txt`,
    });
    expect(download.body).toBe(`${kind}:报告`);
  },
);
