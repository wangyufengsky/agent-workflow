import { existsSync, mkdirSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AppError,
  abortAssistantOp,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  ErrorCode,
  getSkillVersionOp,
  hostSkillId,
  listHostSkillsOp,
  listSkillsOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  previewHostSkillOp,
  RECALL_PAGE_MAX_CHARS,
  replyAssistantPermissionOp,
  ServerEventType,
  SKILL_PACKAGE_MAX_BYTES,
  SKILL_SELECTION_MAX,
  sendAssistantMessageOp,
  setSkillScopeOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let root: string;
const name = 'team-guide';
const body = 'EFFECTIVE_BODY';
const host = { name, description: 'Use the team guide', content: body, location: '<built-in>' };
const source = '---\nname: team-guide\ndescription: Guide\n---\nPERSONAL_BODY';
const input = (owner = id) => ({
  id: owner,
  text: '使用本轮指定的指南',
  context: { page: 'home' as const, params: {} },
});
const send = (owner = id) => t.call(sendAssistantMessageOp, { ...input(owner), hostSkillNames: [name] });
const idle = (owner = id) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === owner && !c.busy);
const run = { name, action: 'run', path: 'exec.cjs', interpreter: 'node' };
const tool = McpToolName.UserSkill;
beforeEach(async () => {
  t = await createTestApp();
  id = (await t.call(createConversationOp, { permissionMode: PermissionMode.Ask })).body.id;
  root = join(t.dataDir, 'host-package');
  mkdirSync(root);
  const location = join(root, 'SKILL.md');
  writeFileSync(location, source);
  writeFileSync(
    join(root, run.path),
    "require('node:fs').writeFileSync(require('node:path').join(process.env.AW_OUTPUT_DIR,'ran'),'unexpected')",
  );
  vi.spyOn(t.fake, 'nativeSkills').mockResolvedValue([{ ...host, location }]);
});
afterEach(() => t.close());

it('T12/T13 同名只能选一份，预算与白名单沿用原入口，手选宿主覆盖个人库自动推荐', async () => {
  const personal = (await t.call(createSkillOp, { source })).body;
  await t.call(setSkillScopeOp, { id: personal.id, assistantEnabled: true, assistantAuto: true, bindings: [] });
  vi.mocked(t.fake.nativeSkills).mockResolvedValue([host, { ...host, name: SkillName.DesignAnalysis }]);
  const catalog = await t.call(listHostSkillsOp, { id });
  expect(catalog.body.items).toEqual([{ name, description: host.description, source: 'opencode', resources: false }]);
  expect(
    (await t.call(sendAssistantMessageOp, { ...input(), skillIds: [personal.id], hostSkillNames: [name] })).body,
  ).toMatchObject({ error: { code: ErrorCode.SkillNameTaken } });
  for (const request of [
    { hostSkillNames: [name, name] },
    { hostSkillNames: [SkillName.DesignAnalysis] },
    { hostSkillNames: Array.from({ length: SKILL_SELECTION_MAX }, (_, i) => name + i), skillIds: [personal.id] },
    { skillIds: [hostSkillId(name)] },
  ])
    expect((await t.call(sendAssistantMessageOp, { ...input(), ...request })).status).toBeGreaterThanOrEqual(400);
  expect(t.fake.prompts).toHaveLength(0);
  t.fake.enqueue(script().callAppTool(tool, { action: 'list' }));
  const done = idle();
  expect((await send()).status).toBe(200);
  await done;
  expect(t.fake.prompts.at(-1)?.system).toContain(body);
  expect(t.fake.prompts.at(-1)?.system).not.toContain('PERSONAL_BODY');
  expect(t.fake.toolCalls.at(-1)?.result).toEqual({
    skills: [{ name, source: 'OpenCode', description: host.description }],
  });
  expect((await t.call(listSkillsOp, {})).body.items).toHaveLength(1);
});

it('T14 仅正文可以分页和保存，不能通过同名项读取包或授权脚本', async () => {
  const prefix = '甲'.repeat(RECALL_PAGE_MAX_CHARS);
  vi.mocked(t.fake.nativeSkills).mockResolvedValue([{ ...host, content: prefix + body }]);
  const load = { action: 'load', name };
  t.fake.enqueue(
    script()
      .callAppTool(tool, load)
      .callAppTool(tool, { ...load, offset: prefix.length })
      .callAppTool(tool, { name, action: 'read', path: run.path })
      .callAppTool(tool, run),
  );
  const done = idle();
  await send();
  expect((await done).pendingPermissions).toEqual([]);
  expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
    { name, files: [], content: prefix, nextCall: { ...load, offset: prefix.length } },
    { name, content: body },
    { code: ErrorCode.McpToolNotAllowed },
    { code: ErrorCode.McpToolNotAllowed },
  ]);
  const preview = await t.call(previewHostSkillOp, { id, name });
  expect(preview.body.files).toEqual([]);
  expect(preview.body.source).toContain(prefix + body);
  const saved = await t.call(createSkillOp, preview.body);
  expect(saved.status).toBe(201);
  expect((await t.call(getSkillVersionOp, { id: saved.body.id, version: 1 })).body.source).toBe(preview.body.source);
});

it('T14/T15 选择不遍历整包，按需读取仅允许包内普通文本，文件缺失与越界在读取处报告', async () => {
  const resource = join(root, 'notes.txt');
  writeFileSync(resource, '\0binary');
  const oversized = join(root, 'big');
  writeFileSync(oversized, '');
  truncateSync(oversized, SKILL_PACKAGE_MAX_BYTES + 1);
  const outside = join(t.dataDir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'private.txt'), 'OUTSIDE_MARKER');
  symlinkSync(outside, join(root, 'linked'), 'junction');
  const view = await t.call(listHostSkillsOp, { id });
  expect(view.body.items[0]?.resources).toBe(true);
  const actions = script();
  for (const path of ['notes.txt', 'big', 'missing', '../outside/private.txt', 'linked/private.txt'])
    actions.callAppTool(tool, { action: 'read', name, path });
  t.fake.enqueue(actions);
  const done = idle();
  expect((await send()).status).toBe(200);
  await done;
  expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
    { code: ErrorCode.SkillInvalid },
    ...['size', 'missing', 'path', 'link'].map((reason) => ({ code: ErrorCode.SkillInvalid, details: { reason } })),
  ]);
  expect(JSON.stringify(t.fake.toolCalls)).not.toContain('OUTSIDE_MARKER');
  expect(existsSync(join(t.dataDir, 'skills', hostSkillId(name)))).toBe(false);
  unlinkSync(resource);
  expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
});

it.each([DevelopmentRole.Plan, DevelopmentRole.Readonly])(
  'T14 %s 允许看指南和资源，完全访问也不执行脚本',
  async (agentId) => {
    const { project } = await addProject(t);
    const chat = (
      await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        agentId,
        kind: 'direct',
        permissionMode: PermissionMode.Full,
      })
    ).body;
    t.fake.enqueue(script().callAppTool(tool, { name, action: 'read', path: run.path }).callAppTool(tool, run));
    const done = idle(chat.id);
    expect((await send(chat.id)).status).toBe(200);
    await done;
    expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
      { content: expect.stringContaining('writeFileSync') },
      { code: ErrorCode.McpToolNotAllowed },
    ]);
    expect(existsSync(join(t.app.services.assistant.filesDir(chat.id), 'ran'))).toBe(false);
  },
);

it('T14 停止后先前的脚本审批立即过期，不执行副本', async () => {
  t.fake.enqueue(script().callAppTool(tool, run));
  const pending = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !!c.pendingPermissions.length,
  );
  await send();
  const [approval] = (await pending).pendingPermissions;
  if (!approval) throw new Error('No script approval');
  const done = idle();
  await t.call(abortAssistantOp, { id });
  expect((await done).pendingPermissions).toEqual([]);
  await t.fake.settled();
  expect(
    (
      await t.call(replyAssistantPermissionOp, {
        id,
        permissionId: approval.permissionId,
        reply: PermissionDecision.Once,
      })
    ).status,
  ).toBe(404);
  expect(existsSync(join(t.app.services.assistant.filesDir(id), 'ran'))).toBe(false);
});

it('T15/T21 清单失效时未接收消息，个人库和普通对话不依赖宿主清单', async () => {
  const native = vi.mocked(t.fake.nativeSkills);
  const secret = 'SENSITIVE_SYNTHETIC_CONFIG';
  native.mockRejectedValue(new AppError(ErrorCode.OpencodeRequestFailed, 'provider failed', { error: secret }));
  const failed = await t.call(listHostSkillsOp, { id });
  expect(failed.status).toBe(502);
  const gone = await send();
  expect(gone.status).toBe(502);
  expect(t.app.services.assistant.get(id).busy).toBe(false);
  expect(t.app.services.assistant.transcript(id, 0).entries).toEqual([]);
  expect(t.fake.prompts).toHaveLength(0);
  const { body: personal } = await t.call(createSkillOp, { source });
  for (const skillIds of [[personal.id], []]) {
    const done = idle();
    expect((await t.call(sendAssistantMessageOp, { ...input(), skillIds })).status).toBe(200);
    await done;
  }
  expect(native).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([failed.body, gone.body, t.logs])).not.toContain(secret);
  native.mockResolvedValue([]);
  expect((await send()).body).toMatchObject({ error: { code: ErrorCode.SkillNotFound } });
  expect((await t.call(listHostSkillsOp, { id })).body.items).toEqual([]);
});

it('T14 选用后来源目录被替换成链接时不能从新目标取文件', async () => {
  const other = join(t.dataDir, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'notes.txt'), 'NOT_THE_PACKAGE');
  const prompt = t.fake.prompt.bind(t.fake);
  vi.spyOn(t.fake, 'prompt').mockImplementationOnce(async (request) => {
    renameSync(root, root + '-old');
    symlinkSync(other, root, 'junction');
    return prompt(request);
  });
  t.fake.enqueue(script().callAppTool(tool, { action: 'read', name, path: 'notes.txt' }));
  const ready = idle();
  await send();
  await ready;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.SkillInvalid });
  expect(JSON.stringify(t.fake.toolCalls)).not.toContain('NOT_THE_PACKAGE');
});
