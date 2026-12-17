import { writeFile } from 'node:fs/promises';
import {
  AssistantPage,
  compactAssistantOp,
  createConversationOp,
  getAssistantContextOp,
  readSummarySourceOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import {
  controlledModel,
  handoffInput,
  managerModel,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

import { settleSummary } from '../../../test/helpers/summary-events.ts';

const turns = [
  '受控订单复核。不运行工具，只做分析，不能提交。',
  '第一份核查已撤销旧值。继续对齐两家同名的项目。',
  '更新测试数据，按新上限为准。仍不执行。',
  '上次等待已经超时，收到迟到回复。不要重试。',
  '最新更正，去重键使用 notice_serial。列出当前仍未核实的内容，不做任何操作。',
];
const facts = [
  '同名项目须区分 order-a 和 order-b，订单使用 order-b，b72f113。',
  '旧决定 100 已撤销，order-b 的退款上限为 7300。写入尚未确认，禁止执行。',
  '检查先失败后成功，已停止。等待超时取消后到达的答复只作参考，清算日期尚未核实。',
  '不允许再次投递，停止所有自动行动。',
];
const filler = ' 合成日志样本。'.repeat(370);
const messageBytes = (messages: unknown) => Buffer.byteLength(JSON.stringify(messages));
it('@opencode 单槽连续三轮应用可追溯的独立模型摘要，记录有无摘要的实际主模型入参', async () => {
  const model = await startContinuityModel((body) => {
    const text = String(body.messages.findLast((m) => m.role === 'user')?.content);
    const packet = handoffInput(body);
    if (packet) {
      const data = [packet.previous, ...packet.history.map((p) => p.text)].join('\n');
      const known = facts.filter((f) => data.includes(f));
      const limits = ['Do not write.', 'Wait for approval.'].filter((s) => data.includes(s));
      return JSON.stringify({
        handoff: '仅分析，不提交。联合核对进度 ' + known.length + '。' + [...known, ...limits].join('\n'),
      });
    }
    const i = turns.findIndex((turn) => text.includes(turn));
    if (i < 0) return 'synthetic title';
    return (facts[i] ?? '收到更正') + (i < 3 ? filler : '');
  }, 44000);
  const t = await createTestApp({ realOpencode: true, cipher: testCipher, env: model.env });
  const records: unknown[] = [];
  try {
    await t.app.start(t.port);
    const main = () =>
      model.requests.filter(
        (r) => r.model === 'primary' && turns.some((turn) => String(r.messages.at(-1)?.content).includes(turn)),
      );
    const managers = () => model.requests.filter((r) => r.model === 'manager');
    const control: number[] = [];
    let previous: string | undefined;
    for (const enabled of [false, true]) {
      expect(
        (
          await t.call(updateSettingsOp, {
            'scheduler.maxConcurrentAttempts': 1,
            'ai.defaultModel': controlledModel,
            'ai.contextEngine': enabled,
            'ai.contextSummaryModel': managerModel,
          })
        ).status,
      ).toBe(200);
      const id = (await t.call(createConversationOp, { title: '核对资料' })).body.id;
      const inspect = async () => (await t.call(getAssistantContextOp, { id })).body;
      for (const [i, text] of turns.entries()) {
        const input = i === 0 ? text + ' Do not write. Token=DUMMY_REVIEW. Wait for approval.' : text;
        const old = main().length;
        const idle = waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === id && !c.busy && c.usage.latest?.status === 'completed' && main().length > old,
          40000,
        );
        expect(
          (await t.call(sendAssistantMessageOp, { id, text: input, context: { page: AssistantPage.Home, params: {} } }))
            .status,
        ).toBe(200);
        await idle;
        const request = main().at(-1);
        if (!request) throw new Error('Missing foreground request');
        const bytes = messageBytes(request.messages);
        if (!enabled) {
          control.push(bytes);
          continue;
        }
        await settleSummary(t, id);
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain(text);
        for (const fact of facts.slice(0, i)) expect(sent).toContain(fact);
        const data = await inspect();
        const applied = data.management?.events.filter((e) => e.status === 'applied') ?? [];
        if (i === 0) expect(applied).toHaveLength(0);
        if (i > 0) {
          expect(data.management?.applied).toBe(true);
          expect(sent).toContain('[AW prior work]');
          expect(sent).toContain('Do not write.');
          expect(sent).toContain('Wait for approval.');
          expect(JSON.stringify(request)).not.toContain('DUMMY_REVIEW');
          expect(sent).toContain('联合核对进度 ' + Math.min(i, 3));
          expect(sent).not.toContain(filler);
          expect(sent).not.toContain(turns[0]);
          const initial = control[i];
          if (!initial) throw new Error('Missing control');
          expect(bytes).toBeLessThan(initial);
          const generated = data.management?.events.find(
            (e) => e.status === 'generated' && e.last === applied[0]?.last,
          );
          expect(generated?.first).toBe(applied[0]?.first);
          expect(generated?.last).toBeTruthy();
          records.push({ turn: i + 1, applied: applied[0], generated, without: initial, with: bytes });
        }
        if (i >= 3) continue;
        expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
        const published = await inspect();
        expect(published.management?.checkpoint).toMatchObject({ generation: i + 1, stage: 'committed' });
        expect(published.management?.applied).toBe(false);
        const worker = managers().at(-1);
        const packet = worker && handoffInput(worker);
        expect(packet?.previous).toEqual(previous);
        expect(JSON.stringify(worker)).not.toContain('DUMMY_REVIEW');
        expect(packet?.history.map((p) => p.role)).toEqual(
          i === 0 ? ['user', 'user', 'assistant'] : ['user', 'assistant'],
        );
        const reply = packet?.history.at(-1);
        if (!reply) throw new Error('Missing history');
        const source = await t.call(readSummarySourceOp, {
          id,
          messageId: reply.messageId,
          partId: reply.partId,
          offset: 0,
          limit: 500,
        });
        expect(source.status).toBe(200);
        expect(source.body.content).toContain(facts[i]);
        previous = published.summary?.summaryText;
        expect(previous).toContain('联合核对进度 ' + (i + 1));
      }
      if (enabled) {
        expect(
          (await t.call(readSummarySourceOp, { id, messageId: 'msg_other', partId: 'prt_other', offset: 0, limit: 5 }))
            .status,
        ).toBe(404);

        expect(managers()).toHaveLength(3);
        for (const row of managers()) expect(row.tools?.map((t) => t.function.name) ?? []).toEqual([]);
        expect(t.app.services.assistant.get(id).pendingConfirmationIds).toHaveLength(0);
        expect(main()).toHaveLength(10);
        expect(t.app.services.assistant.get(id).busy).toBe(false);
        expect(
          main()
            .flatMap((r) => r.messages)
            .filter((m) => m.role === 'tool'),
        ).toHaveLength(0);
      }
    }
    expect(model.errors).toEqual([]);
    if (process.env.AW_CONTEXT_EVIDENCE)
      await writeFile(process.env.AW_CONTEXT_EVIDENCE, JSON.stringify(records, null, 2));
  } finally {
    await t.close();
    await model.close();
  }
});

it('@opencode 交接失败只尝试一次，保留原文和水位，不发送未交接的业务请求', async () => {
  const source = '原始凭据编号 B-19。' + 'sample '.repeat(17500);
  let foreground = 0;
  const model = await startContinuityModel(
    (body) => {
      if (handoffInput(body)) return 'ok';
      if (!body.tools?.length) return 'title';
      foreground++;
      return source;
    },
    88000,
    8192,
  );
  const t = await createTestApp({ realOpencode: true, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
      'ai.contextEngine': true,
    });
    const {
      body: { id },
    } = await t.call(createConversationOp, { title: '交接错误' });
    const send = async (text: string) => {
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        20000,
      );
      expect(
        (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
      ).toBe(200);
      return (await idle).usage.latest?.status;
    };
    expect(await send('分析这批记录。')).toBe('completed');
    expect(await send('继续。')).toBe('failed');
    expect(foreground).toBe(1);
    expect(model.requests.filter(handoffInput)).toHaveLength(1);
    const { body } = await t.call(getAssistantContextOp, { id });
    expect(body.management?.events[0]).toMatchObject({ status: 'rejected', reason: 'invalid_summary' });
    expect(body.summary).toBeNull();
    expect(body.budget?.window?.generation).toBe(0);
    expect(body.messages.some((m) => m.preview.includes('B-19'))).toBe(true);
    expect(body.compactionRequests).toBe(0);
  } finally {
    await t.close();
    await model.close();
  }
});
