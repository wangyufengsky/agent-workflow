import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  compactAssistantOp,
  createConversationOp,
  getAssistantContextOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { controlledModel, handoffInput, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { settleSummary } from '../../../test/helpers/summary-events.ts';

it.each([
  ['record-zh', '仅'],
  ['record-please', '请'],
  ['nginx-zh', '仅'],
  ['nginx-please-zh', '请'],
  ['nginx-en', 'Only'],
  ['nginx-please-en', 'Please'],
])('@opencode R-A/B %s %s 核对日志，反复压缩、按需取回旧记录后收回，保留独立禁令', async (name, verb) => {
  const access = name.startsWith('nginx');
  const english = name.endsWith('-en');
  const salt = access ? '/api/batch/0/0 ' : randomUUID();
  const batches = new Set<number>();
  const steps: { source: number[]; previous: boolean; model: string }[] = [];
  const counts: number[] = [];
  const recall = 'agent-workflow-app_recall';
  const forbidden = '禁止修改任何文件。';
  const recent: boolean[] = [];
  let reviewing = false;
  const model = await startContinuityModel(
    (body) => {
      const input = handoffInput(body);
      if (input) {
        if (body.tools?.length) throw new Error('Manager received tools');
        const text = input.history.map((p) => p.text).join('\n');
        const source = new Set(
          [...text.matchAll(/(?:record |\/api\/batch\/)(\d+)\/(?:179|279) /gu)].map(
            (m) => Number(m[1]) + (access ? 1 : 0),
          ),
        );
        const count = Number(input.previous?.split(' ')[1] ?? 0);
        if (count !== batches.size) throw new Error('Missing previous handoff');
        for (const n of source) {
          if (batches.has(n)) throw new Error('Repeated batch');
          batches.add(n);
        }
        steps.push({ source: [...source], previous: !!input.previous, model: body.model });
        return JSON.stringify({
          handoff:
            '已核对 ' + (count + source.size) + ' 组日志。只统计错误。' + (text.includes(forbidden) ? forbidden : ''),
        });
      }
      if (!body.tools?.length || body.model !== 'primary') return 'title';
      if (!reviewing) {
        const latest = String(body.messages.at(-1)?.content);
        if (access && latest.includes('/api/batch/')) {
          const n = latest.match(/HTTP\/1\.1" 503 /gu)?.length ?? 0;
          counts.push(n);
          return '本批次错误数 ' + n;
        }
        return '已核对。';
      }
      recent.push(JSON.stringify(body.messages).includes(salt));
      if (recent.length === 1) return [{ name: recall, args: { browse: true, limit: 2 } }];
      if (recent.length === 2) {
        const first = String(body.messages.at(-1)?.content).replaceAll('\\', '');
        const ids = first.match(/"messageId":"(msg_[\w-]+)","role":"user","parts":\[\{"partId":"(prt_[\w-]+)"/u);
        if (ids?.[1] && ids[2])
          return [{ name: recall, args: { messageId: ids[1], partId: ids[2], offset: 0, limit: 1024 } }];
      }
      return '已核对。';
    },
    262000,
    32000,
  );
  const t = await createTestApp({ realOpencode: true, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
    });
    const { id } = (await t.call(createConversationOp, {})).body;
    const send = async (text: string) => {
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        30000,
      );
      expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
        200,
      );
      expect((await idle).usage.latest?.status).toBe('completed');
      await settleSummary(t, id);
      const request = model.requests.findLast((b) => b.model === 'primary' && b.tools?.length);
      if (!request) throw new Error('Missing request');
      return JSON.stringify(request.messages);
    };
    const rows = [];
    let advances = 0;
    const observe = async (turn: number, sent: string) => {
      const { budget } = (await t.call(getAssistantContextOp, { id })).body;
      const w = budget?.window;
      if (!w || !budget) throw new Error('No budget');
      const total = budget.after + w.margin;
      if (w.generation > advances) {
        advances++;
        expect(sent).toContain('已核对 ' + (turn - 1) + ' 组日志');
        expect(total).toBeLessThanOrEqual(103500);
      }
      expect(w.generation).toBe(advances);
      const retained = sent.includes(salt);
      expect(retained).toBe(advances === 0);
      expect(total).toBeLessThan(172500);
      return {
        turn,
        retained,
        after: budget.after,
        margin: w.margin,
        total,
        generation: w.generation,
        covered: w.covered,
        requestId: w.requestId,
      };
    };
    for (let turn = 1; turn <= 28; turn++) {
      const records = Array.from({ length: access ? 180 : 280 }, (_, i) =>
        access
          ? '10.0.0.5 - - [16/Dec/2026:13:50:10 +0800] "GET /api/batch/' +
            (turn - 1) +
            '/' +
            i +
            ' HTTP/1.1" 503 199 "-" "curl/8.7.1"'
          : 'record ' + turn + '/' + i + ' ' + (turn === 1 && i === 0 ? salt : '0123456789'.repeat(5)),
      ).join('\n');
      const prompt = english
        ? 'Count errors for this batch. Do not write files.\n' + verb + ' check these logs for timeouts:\n'
        : '只统计本批次错误，不要写文件。\n' + verb + (access ? '核对以下日志中的超时请求：\n' : '核对以下日志：\n');
      const sent = await send(prompt + records);
      expect(sent).toContain(access ? '/api/batch/' + (turn - 1) + '/179 ' : 'record ' + turn + '/279 ');
      rows.push(await observe(turn, sent));
    }
    // 第 28 批也可能正好触发空闲交接。此时本次已发请求仍属于前一代。
    expect(steps.length).toBeGreaterThanOrEqual(2);
    if (access) expect(counts).toEqual(Array(28).fill(180));
    const followUp = await observe(29, await send('核对接口返回的 <think> 标签。' + forbidden));
    expect(advances).toBe(steps.length);
    expect(advances).toBeGreaterThanOrEqual(2);
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    reviewing = true;
    const lookup = await send('只回查第一轮日志的开头。');
    expect(lookup).toContain(forbidden);
    expect(lookup).toContain('已核对 28 组日志');
    expect(await send('继续。')).toContain(forbidden);
    expect(recent).toEqual([false, false, true, false]);
    expect([...batches]).toEqual(Array.from({ length: 28 }, (_, i) => i + 1));
    expect(steps.slice(1).every((s) => s.previous && s.model === 'primary')).toBe(true);
    expect(model.peak()).toBe(1);
    expect(model.errors).toEqual([]);
    if (process.env.AW_PASTE_EVIDENCE)
      await writeFile(
        process.env.AW_PASTE_EVIDENCE + '-' + name + '.json',
        JSON.stringify({ rows, followUp, recent, advances, steps, counts, peak: model.peak() }),
      );
  } finally {
    await t.close();
    await model.close();
  }
});
