import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantToolName,
  createConversationOp,
  getAssistantContextOp,
  listAssistantMemoriesOp,
  listConfirmationsOp,
  listDevelopmentWorkspacesOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  readDevelopmentProposal,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { controlledModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const clock = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.GetCurrentTime;
it('@opencode 受管首发和同一用户轮的续发都核算 SDK 实际消息和定义，仍完成下一步', async () => {
  const marker = randomUUID();
  const text = '仅用 get_current_time 核对时间，给出结论。更正：不允许自动退款。' + marker;
  let count = 0;
  const endpoint = await startContinuityModel((body) => {
    if (body.model !== 'primary' || !body.tools?.length || !JSON.stringify(body.messages).includes(marker))
      return 'title';
    count++;
    if (count === 1) return [{ name: clock, args: {} }];
    return '已核实时间，无退款。';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.contextEngine': true,
    });
    const { id } = (await t.call(createConversationOp, { title: '受管请求' })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    expect(
      (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
    ).toBe(200);
    await idle;
    const detail = (await t.call(getAssistantContextOp, { id })).body;
    const sent = endpoint.requests.flatMap((body, i) =>
      body.tools?.length && JSON.stringify(body.messages).includes(marker)
        ? [
            {
              ...endpoint.wire[i],
              toolBytes: Buffer.byteLength(JSON.stringify(body.tools)),
              tools: body.tools.length,
              hasClock: body.tools.some((t) => t.function.name === clock),
              restriction: JSON.stringify(body.messages).includes(text),
              result: body.messages.some((m) => m.role === 'tool' && m.tool_call_id),
            },
          ]
        : [],
    );
    if (process.env.AW_WIRE_EVIDENCE)
      await writeFile(process.env.AW_WIRE_EVIDENCE, JSON.stringify({ sent, budget: detail.budget }, null, 2));
    expect(endpoint.errors).toEqual([]);
    expect(t.app.services.assistant.get(id).usage.latest?.status).toBe('completed');
    expect(
      t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.ToolResult),
    ).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.result).toBe(true);
    expect(detail.compactionRequests).toBe(0);
    const limit = 88000 - 3000;
    for (const row of sent) {
      expect(row).toMatchObject({ hasClock: true, restriction: true, hasPrivateHeader: false });
      expect(row.toolBytes).toBeLessThanOrEqual(20000 * 3);
      expect(Math.ceil((row.bytes ?? Infinity) / 3)).toBeLessThanOrEqual(0.45 * limit);
    }
    expect(detail.measuredInput).toBe(120);
    expect(detail.budget?.window?.delivery).toBe('sent');
    expect(detail.lastSent?.window?.requestId).toEqual(detail.budget?.window?.requestId);
    const b = detail.lastSent;
    if (!b?.window) throw new Error('Missing delivery');
    expect(
      b.systemTokens +
        b.dialogueTokens +
        b.toolOutputTokens +
        b.summaryTokens +
        b.mediaTokens +
        b.externalTokens +
        b.toolTokens +
        (b.otherTokens ?? 0),
    ).toBe(b.after);
    expect(b.otherTokens).toBeGreaterThan(0);
    expect(detail.projection?.map((p) => p.kind)).toEqual(['protected', 'original']);
    expect(detail.messages.filter((m) => m.sent).map((m) => m.id)).toEqual(detail.projection?.map((p) => p.messageId));
    expect(detail.projection?.at(-1)?.messageId).not.toEqual(detail.messages.at(-1)?.id);
    expect(JSON.stringify(detail)).not.toContain(clock + ' {}');
    expect(detail.budget?.limit).toBe(limit);
    expect(detail.budget?.toolTokens).toBe(Math.ceil((sent[1]?.toolBytes ?? 0) / 3));
    expect(detail.budget?.after).toBe(Math.ceil((sent[1]?.bytes ?? 0) / 3));
  } finally {
    await t.close();
    await endpoint.close();
  }
});

it('@opencode K10 通用对话首步保留系统要求的开发提议，确认前不创建工作区或修改文件', async () => {
  const marker = randomUUID();
  const text = '请把 README.md 第一行标题改为报表导出，保留其余内容。' + marker;
  const suggest = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment;
  const sent: { instructed: boolean; available: boolean; result: boolean }[] = [];
  const endpoint = await startContinuityModel((body) => {
    const messages = JSON.stringify(body.messages);
    if (body.model !== 'primary' || !body.tools?.length || !messages.includes(marker)) return 'title';
    const available = body.tools.some((t) => t.function.name === suggest);
    sent.push({
      instructed: body.messages.some((m) => m.role === 'system' && JSON.stringify(m).includes(suggest)),
      available,
      result: body.messages.some((m) => m.role === 'tool' && m.tool_call_id),
    });
    if (available && sent.length === 1)
      return [{ name: suggest, args: { requirement: text, recommendation: 'direct', reason: '只改标题' } }];
    return '确认在当前工作区本地修改吗？';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { project, repo } = await addProject(t);
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
    await idle;
    expect(endpoint.errors).toEqual([]);
    expect(sent[0]).toEqual({ instructed: true, available: true, result: false });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.result).toBe(true);
    const entry = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.ToolResult);
    expect(entry?.data.tool).toBe(suggest);
    expect(readDevelopmentProposal(entry?.data.output ?? '')).toMatchObject({ projectId, requirement: text });
    expect((await t.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
    expect(await repo.git('status', '--porcelain')).toBe('');
  } finally {
    await t.close();
    await endpoint.close();
  }
});

it('@opencode K10 当前技能点名的工具在下一步可用，记忆仅进入确认', async () => {
  const content = '交付代号为 ' + randomUUID();
  const create = MCP_ASSISTANT_TOOL_PREFIX + 'memory_create';
  const sent: { skill: boolean; named: boolean; available: boolean }[] = [];
  const endpoint = await startContinuityModel((body) => {
    if (body.model !== 'primary' || !body.tools?.length || !JSON.stringify(body.messages).includes(content))
      return 'title';
    const skill = body.tools.some((t) => t.function.name === 'skill');
    const named = body.messages.some((m) => m.role === 'tool' && JSON.stringify(m).includes(create));
    const available = body.tools.some((t) => t.function.name === create);
    sent.push({ skill, named, available });
    if (sent.length === 1 && skill) return [{ name: 'skill', args: { name: SkillName.AssistantMemory } }];
    if (sent.length === 2 && named && available) return [{ name: create, args: { scope: 'project', content } }];
    return '请确认提议。';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { project } = await addProject(t);
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    await t.call(sendAssistantMessageOp, {
      id,
      text: '请记住，仅限这个项目，' + content,
      context: { page: AssistantPage.Home, params: {} },
    });
    await idle;
    expect(endpoint.errors).toEqual([]);
    expect(sent[0]?.skill).toBe(true);
    expect(sent[1]).toMatchObject({ named: true, available: true });
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual([]);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([{ input: { projectId, content } }]);
  } finally {
    await t.close();
    await endpoint.close();
  }
});
