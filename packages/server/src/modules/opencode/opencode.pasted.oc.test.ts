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
import { controlledModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

it.each(['仅', '请'])('@opencode R-A/B %s核对日志，反复压缩、按需取回旧记录后收回，保留独立禁令', async (verb) => {
  const salt = randomUUID();
  const recall = 'agent-workflow-app_recall';
  const forbidden = '禁止修改任何文件。';
  const recent: boolean[] = [];
  let reviewing = false;
  const model = await startContinuityModel(
    (body) => {
      if (!body.tools?.length || body.model !== 'primary') return 'title';
      if (!reviewing) return '已核对。';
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
      const request = model.requests.findLast((b) => b.model === 'primary' && b.tools?.length);
      if (!request) throw new Error('Missing request');
      return JSON.stringify(request.messages);
    };
    const rows = [];
    let advances = 0;
    for (let turn = 1; turn <= 28; turn++) {
      const records = Array.from(
        { length: 280 },
        (_, i) => 'record ' + turn + '/' + i + ' ' + (turn === 1 && i === 0 ? salt : '0123456789'.repeat(5)),
      ).join('\n');
      const sent = await send('只统计本批次错误，不要写文件。\n' + verb + '核对以下日志：\n' + records);
      expect(sent).toContain('record ' + turn + '/279 ');
      const { budget } = (await t.call(getAssistantContextOp, { id })).body;
      const w = budget?.window;
      if (!w || !budget) throw new Error('No budget');
      const total = budget.after + w.margin;
      if (w.attempts) {
        advances++;
        expect(total).toBeLessThanOrEqual(103500);
      }
      const retained = sent.includes(salt);
      expect(retained).toBe(advances === 0);
      expect(total).toBeLessThan(172500);
      rows.push({
        turn,
        retained,
        after: budget.after,
        margin: w.margin,
        total,
        generation: w.generation,
        covered: w.covered,
        requestId: w.requestId,
      });
    }
    expect(advances).toBeGreaterThanOrEqual(2);
    await send('核对接口返回的 <think> 标签。' + forbidden);
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    reviewing = true;
    expect(await send('只回查第一轮日志的开头。')).toContain(forbidden);
    expect(await send('继续。')).toContain(forbidden);
    expect(recent).toEqual([false, false, true, false]);
    expect(model.peak()).toBe(1);
    expect(model.errors).toEqual([]);
    if (process.env.AW_PASTE_EVIDENCE)
      await writeFile(
        process.env.AW_PASTE_EVIDENCE + (verb === '仅' ? '-only' : '-please') + '.json',
        JSON.stringify({ rows, recent, advances }),
      );
  } finally {
    await t.close();
    await model.close();
  }
});
