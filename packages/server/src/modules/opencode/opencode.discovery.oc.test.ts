import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ATTACHMENT_NAME_HEADER,
  attachmentSchema,
  changeSessionRuleOp,
  changeWorkspaceMcpOp,
  createConversationOp,
  DevelopmentRole,
  getAssistantContextOp,
  listCollaborationsOp,
  listConfirmationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRulesOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
  type WindowMeasure,
  windowMeasureSchema,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import {
  controlledModel,
  handoffInput,
  handoffReply,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

import { service } from '../../../test/helpers/workspace-mcp.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const recall = 'agent-workflow-app_recall';
const target = 'vault_lab_save_page';
it('@opencode K10 按需加载未出现的外部工具，仅选准确命名空间，关闭后不再可用', async () => {
  const marker = randomUUID(),
    value = sha(marker);
  let step = 0,
    phase = 'enabled';
  let db: DatabaseSync | undefined;
  const data: {
    requestId: string;
    groups: WindowMeasure['toolGroups'];
    count: number;
    tracked: boolean;
    phase: string;
    names: string[];
    found: boolean;
    loaded: boolean;
    confirmed: boolean;
    bytes: number;
  }[] = [];
  const endpoint = await startContinuityModel((body, digest) => {
    if (!body.tools?.length || !JSON.stringify(body.messages).includes(marker)) return 'title';
    const names = body.tools.map((t) => t.function.name);
    const last = JSON.stringify(body.messages.at(-1)?.content) ?? '';
    const row = db
      ?.prepare(
        'SELECT snapshot FROM context_sends WHERE received_at IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 1',
      )
      .get();
    if (typeof row?.snapshot !== 'string') throw new Error('Missing dispatch reservation');
    const w = windowMeasureSchema.parse(JSON.parse(row.snapshot).window);
    const groups = w.toolGroups;
    const bytes = Buffer.byteLength(JSON.stringify(body.tools));
    const tracked =
      !!groups &&
      Object.values(groups.after).reduce((s, g) => s + g.bytes + g.count, 1) === bytes &&
      w.toolDigest === digest &&
      w.toolCount === names.length &&
      groups.after.aw.count === names.filter((n) => /^agent-workflow(?:-app)?_/.test(n)).length;
    data.push({
      requestId: w.requestId,
      groups,
      count: names.length,
      tracked,
      phase,
      names: names.filter((n) => n.includes('save_page') || n === recall),
      found: last.includes(target),
      loaded: names.includes(target),
      confirmed: last.includes('registered by vault_lab'),
      bytes,
    });
    step++;
    if (step === 1) return [{ name: recall, args: { query: 'save_page' } }];
    if (step === 2 && last.includes(target)) return [{ name: recall, args: { load: [target] } }];
    // 加载和使用之间允许一次核对，避免每次读完前置证据都要重新发现工具。
    if (step === 3 && names.includes(target)) return [{ name: 'read', args: { filePath: 'service.mjs', limit: 1 } }];
    if (step === 4 && names.includes(target)) return [{ name: target, args: { value } }];
    return 'done';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    const { repo, project } = await addProject(t, { files: { 'service.mjs': service } });
    const mcp = Object.fromEntries(
      ['vault', 'vault_lab', 'denied'].map((name) => [
        name,
        { type: 'local', command: [process.execPath, join(repo.path, 'service.mjs'), repo.path, name] },
      ]),
    );
    await writeFile(join(repo.path, 'opencode.json'), JSON.stringify({ mcp }));
    await t.app.start(t.port);
    db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'scheduler.maxConcurrentAttempts': 1 });
    await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
    const { id } = (
      await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        kind: 'direct',
        agentId: DevelopmentRole.Build,
        modelPreference: { model: controlledModel, variant: null },
        permissionMode: PermissionMode.Full,
      })
    ).body;
    const toggle = async (name: string, action: 'enable' | 'disable') =>
      expect((await t.call(changeWorkspaceMcpOp, { id, name, action })).status).toBe(200);
    const send = async () => {
      step = 0;
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        30000,
      );
      const result = await t.call(sendAssistantMessageOp, {
        id,
        text: '使用实验室的归档服务一次。' + marker + ' ' + phase,
        context: { page: 'home', params: {} },
      });
      expect(result.status).toBe(200);
      expect((await idle).usage.latest?.status).toBe('completed');
    };
    await toggle('vault', 'enable');
    await toggle('vault_lab', 'enable');
    await send();
    await toggle('vault_lab', 'disable');
    phase = 'disabled';
    await send();
    const events = await readFile(join(repo.path, 'actions.txt'), 'utf8');
    const disk = sha(await readFile(join(repo.path, 'vault_lab.txt'), 'utf8'));
    if (process.env.AW_DISCOVERY_EVIDENCE)
      await writeFile(
        process.env.AW_DISCOVERY_EVIDENCE,
        JSON.stringify(
          { data, requested: target, dispatch: events.trim(), expected: sha(value), actual: disk },
          null,
          2,
        ),
      );
    expect(endpoint.errors).toEqual([]);
    expect(data.every((d) => d.tracked)).toBe(true);
    expect(data[0]?.groups?.before.other.count).toBeGreaterThanOrEqual(98);
    expect(data[0]?.groups?.after.other.count).toBeLessThan(10);
    expect(data[2]?.groups?.after.other.count).toBe((data[0]?.groups?.after.other.count ?? 0) + 1);
    expect(data[0]?.names).toEqual([recall]);
    expect(data[1]?.found).toBe(true);
    expect(data[2]?.names.sort()).toEqual([recall, target].sort());
    expect(data[3]?.loaded).toBe(true);
    expect(data[4]?.confirmed).toBe(true);
    expect(data.filter((x) => x.phase === 'disabled').map((x) => x.found || x.loaded)).toEqual([false, false]);
    expect(data.every((d) => d.bytes <= 60000 && !d.names.includes('denied_save_page'))).toBe(true);
    expect(events).toBe('vault_lab.save_page\n');
    expect(disk).toBe(sha(value));
  } finally {
    db?.close();
    await t.close();
    await endpoint.close();
  }
}, 90000);

it('@opencode K10 会话定时检查首发携带规则定义，纠正错误参数后仅提请一次确认', async () => {
  const marker = randomUUID();
  const name = 'agent-workflow-app_manage_session_schedule';
  const spec = {
    title: '检查 Git 工作区',
    instruction: '只报告本项目工作区状态',
    frequency: { kind: 'interval', minutes: 120 },
    changesOnly: true,
    local: 'git',
    stopWhen: 'clean',
  };
  const available: boolean[] = [];
  const errors: string[] = [];
  let attempts = 0;
  const endpoint = await startContinuityModel(
    (body) => {
      if (!body.tools?.length || !JSON.stringify(body.messages).includes(marker)) return 'title';
      const tool = body.tools.find((t) => t.function.name === name);
      available.push(!!tool);
      if (available.length === 1 && !tool) return [{ name: recall, args: { load: [name] } }];
      if (!tool) return 'missing';
      const last = JSON.stringify(body.messages.at(-1)?.content);
      if (last?.includes('VALIDATION_FAILED')) errors.push(last);
      attempts++;
      if (attempts === 1) return [{ name, args: { action: 'create', ...spec } }];
      if (attempts === 2) return [{ name, args: { action: 'create', proposal: spec } }];
      if (attempts === 3) return [{ name, args: { action: 'create', spec } }];
      return 'done';
    },
    88000,
    8192,
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    const { project } = await addProject(t);
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
    });
    const { id } = (await t.call(createConversationOp, { title: '定时查看', projectId: project.id })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: `在当前会话安排独立的定时检查，每两小时看项目 Git 工作区，有变化才通知，干净后停止。只提交一个计划让我确认。参考号 ${marker}。`,
      context: { page: 'home', params: {} },
    });
    expect(sent.status).toBe(200);
    expect((await idle).usage.latest?.status).toBe('completed');
    expect(endpoint.errors).toEqual([]);
    expect.soft(available).toEqual([true, true, true, true]);
    const first = endpoint.requests.find((b) => b.tools?.length && JSON.stringify(b.messages).includes(marker));
    const schedule = first?.tools?.find((tool) => tool.function.name === name)?.function;
    expect(schedule?.description).toContain('spec:');
    expect(schedule?.description).toContain('frequency:');
    expect(schedule?.parameters).toMatchObject({
      properties: { spec: { properties: { frequency: expect.any(Object), changesOnly: expect.any(Object) } } },
    });
    expect.soft(errors).toHaveLength(2);
    for (const error of errors) expect.soft(error).toContain('spec.frequency');
    const pending = (await t.call(listConfirmationsOp, { id })).body.items;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ operationId: changeSessionRuleOp.id, status: 'pending' });
    expect((await t.call(sessionRulesOp, { id })).body.items).toHaveLength(0);
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);

it('@opencode K10 要求文档处理员时首步就提供委派工具', async () => {
  const marker = randomUUID();
  const endpoint = await startContinuityModel(() => 'done', 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const uploaded = await t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'service.md' },
      payload: Buffer.from('服务约定中的合成条款'),
    });
    const doc = attachmentSchema.parse(uploaded.json());
    const {
      body: { id },
    } = await t.call(createConversationOp, { title: '服务约定' });
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: `请让文档处理员用附件的原文读取服务约定，核实条款编号 ${marker}。`,
      context: { page: 'home', params: {} },
      attachmentIds: [doc.id],
    });
    expect(sent.status).toBe(200);
    await idle;
    const first = endpoint.requests.find((b) => b.tools?.length && JSON.stringify(b.messages).includes(marker));
    const names = first?.tools?.map((tool) => tool.function.name) ?? [];
    expect(names).toContain('agent-workflow-app_process_document');
    expect(endpoint.errors).toEqual([]);
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);

it('@opencode K10/K11 并行工作按需提供入口，同轮重复提交同一问题只启动一次研究', async () => {
  const ask = 'agent-workflow-app_knowledge_ask';
  const marker = randomUUID();
  const names: string[][] = [];
  const outcomes: string[] = [];
  let attempts = 0,
    projectId = '';
  const endpoint = await startContinuityModel(
    (body) => {
      const user = JSON.stringify(body.messages.findLast((m) => m.role === 'user')?.content ?? '');
      if (!body.tools?.length || !user.includes(marker)) return 'done';
      const available = body.tools.map((t) => t.function.name);
      names.push(available);
      const last = body.messages.at(-1);
      if (last?.role === 'tool') outcomes.push(JSON.stringify(last.content));
      if (names.length === 1 && !available.includes(ask)) return [{ name: recall, args: { load: [ask] } }];
      if (attempts >= 2 || !available.includes(ask)) return 'done';
      attempts++;
      const question = '合成开关最初是什么值？';
      return [{ name: ask, args: attempts === 1 ? { question, projectId } : { projectId, question } }];
    },
    88000,
    8192,
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    const { project } = await addProject(t, { files: { 'switch.ts': 'export const enabled = false;' } });
    projectId = project.id;
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.defaultModel': controlledModel,
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
    });
    const {
      body: { id },
    } = await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: 'direct',
      agentId: DevelopmentRole.Build,
    });
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: `安排只读子智能体确认开关，再查知识库，制作说明 PPT，创建任务。${marker}`,
      context: { page: 'home', params: {} },
    });
    expect(sent.status).toBe(200);
    expect((await idle).usage.latest?.status).toBe('completed');
    expect(endpoint.errors).toEqual([]);
    const items = (await t.call(listCollaborationsOp, { id })).body.items;
    expect(attempts).toBe(2);
    expect.soft(items.filter((i) => i.kind === 'knowledge_conversation')).toHaveLength(1);
    expect.soft(outcomes.filter((s) => s.includes('knowledge_conversation_id'))).toHaveLength(1);
    expect.soft(outcomes.at(-1)).toContain('Earlier action already recorded');
    expect(names[0]).toEqual(
      expect.arrayContaining([
        ask,
        'agent-workflow-app_delegate_work',
        'agent-workflow-app_decks_create',
        'agent-workflow-app_tasks_create',
      ]),
    );
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);

it('@opencode K11 清单仅更新观测时间，3/5/8 干预后只给一次恢复机会', async () => {
  const marker = randomUUID(),
    name = 'catalog_inventory';
  const tips: number[] = [],
    timestamps: number[] = [];
  const handoff = '盘点未发现新记录，只有采样时间发生了变化。';
  let calls = 0;
  const endpoint = await startContinuityModel((body) => {
    const packet = handoffInput(body);
    if (packet) {
      expect(body.tools ?? []).toHaveLength(0);
      expect(packet.history.some((p) => p.tool === name)).toBe(true);
      return handoffReply(handoff);
    }
    const text = JSON.stringify(body.messages);
    if (!body.tools?.length || !text.includes(marker)) return 'title';
    if (text.includes('3 steps')) tips.push(3);
    if (text.includes('5 steps')) tips.push(5);
    if (text.includes('One recovery step')) {
      tips.push(8);
      expect(text).toContain(handoff);
      expect(body.messages.filter((m) => m.role === 'tool')).toHaveLength(1);
    }
    const last = body.messages.findLast((m) => m.role === 'tool');
    const observed = String(last?.content).match(/"checkedAt":(\d+)/u);
    if (observed) timestamps.push(Number(observed[1]));
    if (!body.tools.some((t) => t.function.name === name) || ++calls > 12) return 'done';
    return [{ name, args: { value: 'out' } }];
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    const { repo, project } = await addProject(t, { files: { 'service.mjs': service } });
    const catalog = {
      type: 'local',
      command: [process.execPath, join(repo.path, 'service.mjs'), repo.path, 'catalog'],
    };
    await writeFile(join(repo.path, 'opencode.json'), JSON.stringify({ mcp: { catalog } }));
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
    });
    await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
    const {
      body: { id },
    } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: 'direct',
      agentId: DevelopmentRole.Build,
      permissionMode: PermissionMode.Full,
    });
    expect((await t.call(changeWorkspaceMcpOp, { id, name: 'catalog', action: 'enable' })).status).toBe(200);
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id,
          text: '使用 catalog_inventory 盘点 out。' + marker,
          context: { page: 'home', params: {} },
        })
      ).status,
    ).toBe(200);
    const status = (await idle).usage.latest?.status;
    const { body } = await t.call(getAssistantContextOp, { id });
    expect(endpoint.errors).toEqual([]);
    expect.soft(tips).toEqual([3, 5, 8]);
    expect.soft(timestamps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect.soft(calls).toBe(10);
    expect.soft(endpoint.requests.filter(handoffInput)).toHaveLength(1);
    expect.soft(status).toBe('failed');
    expect.soft(body.budget?.window?.reason).toBe('no_progress');
    expect((await readFile(join(repo.path, 'actions.txt'), 'utf8')).trim().split('\n')).toEqual(
      Array(10).fill('catalog.inventory'),
    );
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);
