import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantTurnStatus,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  ErrorCode,
  hostSkillId,
  listHostSkillsOp,
  listSkillsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  previewHostSkillOp,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { z } from 'zod';
import type { TestApp } from '../../../test/helpers/app.ts';
import { compactionProvider, text } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import '../../../test/setup/git-config.ts';

const skill = (name: string, marker = 'BODY_' + name) =>
  '---\nname: ' + name + '\ndescription: Guide for ' + name + '\n---\n' + marker + '\n';
const context = { page: 'home' as const, params: {} };
const projectName = 'project-guide';
const entry = '.opencode/skills/project-guide/SKILL.md';
type Provider = ReturnType<typeof compactionProvider>;

async function use(t: TestApp, model: Provider, id: string, hostSkillNames: string[], skillIds: string[] = []) {
  const start = model.requests.length;
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  const sent = await t.call(sendAssistantMessageOp, { id, text: '核对材料', context, hostSkillNames, skillIds });
  expect(sent.status).toBe(200);
  expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  const calls = model.requests.slice(start).filter((r) => r.tools.length);
  if (!calls[0]) throw new Error('Expected a real provider request');
  return { request: text(calls[0]), tool: calls.flatMap((r) => r.messages.filter((m) => m.role === 'tool')).at(-1) };
}

it('@opencode T12/T13/T15 五类来源按有效目录选用，宿主缓存、刷新与同名个人版本相互独立', async () => {
  const provider = compactionProvider();
  const env = await provider.start();
  const home = env.OPENCODE_TEST_HOME;
  const settings = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(env.OPENCODE_CONFIG, 'utf8')));
  settings.skills = { paths: [join(home, 'custom')] };
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify(settings));
  for (const [name, path] of Object.entries({
    'xdg-guide': 'CONFIG/opencode/skills',
    'agents-guide': '.agents/skills',
    'global-guide': '.opencode/skills',
    'custom-guide': 'custom',
    'unselected-guide': '.opencode/skills',
  })) {
    const root = join(home, path, name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'SKILL.md'), skill(name));
  }
  // 托管模式按 D206 用内置包的路径覆盖配置文件的 paths。让测试插件按宿主接口追加合成目录。
  // 复用服务直接读取它自己的配置文件，和产品一样不改服务进程的配置。
  if (process.env.AW_TEST_OPENCODE_REUSE !== '1') {
    const plugins = join(home, '.opencode', 'plugins');
    await mkdir(plugins, { recursive: true });
    await writeFile(
      join(plugins, 'paths.js'),
      "export default {id:'guide-paths',server:async()=>({config:async c=>{c.skills.paths.push(" +
        JSON.stringify(join(home, 'custom')) +
        ')}})}',
    );
  }
  const t = await createScriptedApp(env.OPENCODE_CONFIG, { externalSkills: true });
  try {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    const { project, repo } = await addProject(t, {
      files: {
        [entry]: skill(projectName),
        '.opencode/skills/project-guide/reference.txt': 'FROZEN_RESOURCE',
      },
    });
    const projectId = project.id;
    const ordinary = (await t.call(createConversationOp, { projectId })).body.id;
    const ordinaryList = (await t.call(listHostSkillsOp, { id: ordinary })).body.items;
    expect(ordinaryList.map((s) => s.name)).not.toContain(projectName);
    expect(ordinaryList.some((s) => s.name.startsWith('aw-'))).toBe(false);
    await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
    const open = async () =>
      (await t.call(openDevelopmentConversationOp, { projectId, kind: 'direct', agentId: DevelopmentRole.Build })).body
        .id;
    const id = await open();
    const list = async () => (await t.call(listHostSkillsOp, { id })).body.items;
    const items = await list();
    const expected = ['xdg-guide', 'global-guide', 'custom-guide', projectName];
    if (process.env.AW_TEST_OPENCODE_REUSE === '1') expected.push('agents-guide');
    else expect(items.map((s) => s.name)).not.toContain('agents-guide');
    expect(items.map((s) => s.name)).toEqual(expect.arrayContaining([...expected, 'unselected-guide']));
    expect(items).toContainEqual(expect.objectContaining({ name: projectName, source: 'project', resources: true }));
    expect(JSON.stringify(items)).not.toContain('BODY_');
    expect(JSON.stringify(items)).not.toContain(repo.path);
    const original = await use(t, provider, id, expected);
    for (const name of expected) expect(original.request.split('BODY_' + name)).toHaveLength(2);
    expect(original.request).not.toContain('BODY_unselected-guide');
    expect(original.request).not.toContain('name: project-guide');
    expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
    const messages = t.app.services.assistant.transcript(id, 0).entries;
    expect(messages).toContainEqual(
      expect.objectContaining({
        kind: 'user_message',
        data: expect.objectContaining({
          skills: expect.arrayContaining([{ id: hostSkillId(projectName), name: projectName, version: 0 }]),
        }),
      }),
    );
    const pkg = await t.call(previewHostSkillOp, { id, name: projectName });
    expect(pkg.status).toBe(200);
    expect(pkg.body.files).toEqual([
      { path: 'reference.txt', data: Buffer.from('FROZEN_RESOURCE').toString('base64') },
    ]);
    const saved = await t.call(createSkillOp, pkg.body);
    expect(saved.status).toBe(201);
    const file = join(repo.path, entry);
    await writeFile(file, skill(projectName, 'NEW_HOST_INSTRUCTIONS'));
    const cached = await use(t, provider, await open(), [projectName]);
    expect(cached.request).toContain('BODY_project-guide');
    expect(cached.request).not.toContain('NEW_HOST_INSTRUCTIONS');
    // 只清理测试创建的独立实例。产品的刷新按钮仅查询宿主，不处置任何实例。
    const refresh = () =>
      t.app.services.runtime.sdk().instance.dispose({ directory: repo.path }, { throwOnError: true });
    await refresh();
    const updated = await use(t, provider, id, [projectName]);
    expect(updated.request).toContain('NEW_HOST_INSTRUCTIONS');
    expect(updated.request).not.toContain('BODY_project-guide');
    const personal = await use(t, provider, await open(), [], [saved.body.id]);
    expect(personal.request).toContain('BODY_project-guide');
    expect(personal.request).not.toContain('NEW_HOST_INSTRUCTIONS');
    await unlink(file);
    await refresh();
    expect((await list()).some((s) => s.name === projectName)).toBe(false);
    const length = provider.requests.length;
    const gone = await t.call(sendAssistantMessageOp, {
      id,
      text: '原消息再发',
      context,
      hostSkillNames: [projectName],
    });
    expect(gone.body).toMatchObject({ error: { code: ErrorCode.SkillNotFound } });
    expect(provider.requests).toHaveLength(length);
    expect((await t.call(listSkillsOp, {})).body.items).toEqual([
      expect.objectContaining({ id: saved.body.id, version: 1 }),
    ]);
  } finally {
    await t.close();
    await provider.close();
  }
});

it('@opencode T14 按需读取包内资料，拒绝不执行，批准后只在临时副本运行一次', async () => {
  const provider = compactionProvider();
  const env = await provider.start();
  const root = join(env.OPENCODE_TEST_HOME, '.opencode/skills/report-guide');
  const name = 'report-guide';
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), skill(name));
  await writeFile(join(root, 'value.txt'), 'REPORT_DATA');
  await writeFile(
    join(root, 'build.cjs'),
    `
    const fs = require('node:fs');
    const file = require('node:path').join(process.env.AW_OUTPUT_DIR, 'calls.txt');
    fs.appendFileSync(file, '1');
    console.log('SCRIPT_RECEIPT_' + fs.readFileSync('value.txt','utf8'));
    fs.writeFileSync('value.txt','EDITED_COPY');
  `,
  );
  const t = await createScriptedApp(env.OPENCODE_CONFIG);
  try {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    const id = (await t.call(createConversationOp, { permissionMode: PermissionMode.Ask })).body.id;
    const calls = join(t.app.services.assistant.filesDir(id), 'calls.txt');
    const tool = (args: Record<string, unknown>) => {
      provider.inventory.push({ name: MCP_ASSISTANT_TOOL_PREFIX + McpToolName.UserSkill, args: { ...args, name } });
      return use(t, provider, id, [name]);
    };
    const load = await tool({ action: 'load' });
    expect(JSON.stringify(load.tool)).toContain('build.cjs');
    expect(JSON.stringify(load.tool)).toContain('BODY_report-guide');
    expect(existsSync(calls)).toBe(false);
    await writeFile(join(root, 'value.txt'), 'CHANGED_RESOURCE');
    const resource = await tool({ action: 'read', path: 'value.txt' });
    expect(JSON.stringify(resource.tool)).toContain('CHANGED_RESOURCE');
    for (const reply of [PermissionDecision.Reject, PermissionDecision.Once]) {
      const asked = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !!c.pendingPermissions.length,
      );
      const result = tool({ action: 'run', interpreter: 'node', path: 'build.cjs' });
      const [card] = (await asked).pendingPermissions;
      if (!card) throw new Error('Missing native approval');
      expect(card.patterns.join(' ')).toContain('report-guide · OpenCode');
      expect(existsSync(calls)).toBe(false);
      await t.call(replyAssistantPermissionOp, { id, permissionId: card.permissionId, reply });
      const receipt = JSON.stringify((await result).tool);
      if (reply === PermissionDecision.Reject) {
        expect(existsSync(calls)).toBe(false);
        expect(receipt).not.toContain('SCRIPT_RECEIPT_');
      } else {
        expect(receipt).toContain('SCRIPT_RECEIPT_CHANGED_RESOURCE');
        expect(await readFile(calls, 'utf8')).toBe('1');
        expect(await readFile(join(root, 'value.txt'), 'utf8')).toBe('CHANGED_RESOURCE');
      }
    }
    expect(JSON.stringify(t.app.services.assistant.transcript(id, 0).entries)).toContain(
      'SCRIPT_RECEIPT_CHANGED_RESOURCE',
    );
    expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
  } finally {
    await t.close();
    await provider.close();
  }
});
