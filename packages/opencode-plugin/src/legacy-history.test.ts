import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { bytes, checkpoint, historySize, type Messages } from '@aw/shared/context';
import { afterAll, expect, it } from 'vitest';
import { planWindow } from './window.ts';
import { hash, type JsonObject, object, readWire } from './wire.ts';

const recallTool = 'agent-workflow-app_recall';
const searchTool = 'agent-workflow-app_search_designs';
// 旧版按历史各项分别向上取整。固定第 17 条的填充与原始消息指纹，避免跟着新估值重新配平。
const samples = [
  ['text', 5052, '2b641d55a409a657cff675cea4e0b99d9e8f2107277e0409558aa51be0112387'],
  ['textWithTool', 2900, 'fa98b0da01601d1180aa794e2a38c9cc6e0fd2336457217220f79b24224b0946'],
  ['toolError', 352, 'cc92b0bc0a9cbde9d03d9a045c2aba593ca9141b05f2858c0f511d85b49aba1c'],
] as const;
function historyOf(family: (typeof samples)[number][0], padding: number) {
  const sessionID = 'test';
  return Array.from({ length: 32 }, (_, i) => {
    const id = 'msg' + i;
    const label = { sessionID, messageID: id, id: 'p' + i };
    const user = i === 0 || i === 31;
    const info = { id, sessionID, role: user ? 'user' : 'assistant', time: { completed: 1 } };
    if (user) return { info, parts: [{ ...label, type: 'text', text: i === 0 ? '合成任务，保留限制' : '继续' }] };
    const text = '合成记录'.repeat(1536) + (i === 17 ? 'x'.repeat(padding) : '');
    const note = { ...label, type: 'text', text };
    if (family === 'text') return { info, parts: [note] };
    const failed = family === 'toolError';
    const state = {
      input: { query: failed ? text : 'test' },
      time: { start: 0, end: 1 },
      metadata: {},
      ...(failed ? { status: 'error', error: 'synthetic' } : { status: 'completed', output: 'ok' }),
    };
    const action = { ...label, type: 'tool', callID: 'c' + i, tool: searchTool, state };
    return { info, parts: failed ? [action] : [{ ...note, id: 'text' + i }, action] };
  }) as unknown as Messages;
}

function fingerprint(history: Messages) {
  const json = JSON.stringify(history, (_, value: unknown) =>
    object(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
  return createHash('sha256').update(json).digest('hex');
}

function request(history: Messages) {
  // 原来只计入两个常数。本次将其按旧口径具化成等量字节，再由生产路径单独计量整个请求。
  const system = { role: 'system', content: '' };
  system.content = 's'.repeat(5184 * 4 - bytes(system));
  const tools = Array.from({ length: 161 }, (_, i) => ({
    type: 'function',
    function: {
      name: [recallTool, searchTool][i] ?? 'business_' + i,
      description: 'd'.repeat(1650),
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
  }));
  const last = tools.at(-1);
  if (!last) throw new Error('Missing catalog');
  last.function.description += 'x'.repeat(77496 * 4 - bytes(tools));
  const messages: JsonObject[] = [system];
  for (const { info, parts } of history) {
    const note = parts.find((p) => p.type === 'text');
    const row: JsonObject = { role: info.role, content: note?.text ?? null };
    messages.push(row);
    const tool = parts.find((p) => p.type === 'tool');
    if (!tool) continue;
    const { state, callID } = tool;
    if (state.status !== 'completed' && state.status !== 'error') throw new Error('Open call in closed history');
    row.tool_calls = [
      { id: callID, type: 'function', function: { name: tool.tool, arguments: JSON.stringify(state.input) } },
    ];
    messages.push({
      role: 'tool',
      tool_call_id: callID,
      content: state.status === 'error' ? state.error : state.output,
    });
  }
  return readWire(JSON.stringify({ model: 'primary', messages, tools }));
}

const metrics: unknown[] = [];
afterAll(() => {
  if (process.env.AW_LEGACY_EVIDENCE) writeFileSync(process.env.AW_LEGACY_EVIDENCE, JSON.stringify(metrics, null, 2));
});
it.each(samples)('K02 逐字复用旧历史 %s，按线上协议覆盖到最后一个已闭合步骤', (family, padding, digest) => {
  const history = historyOf(family, padding);
  expect(fingerprint(history)).toBe(digest);
  const { dialogue, toolOutput, summary } = historySize(history);
  const legacy = [dialogue, toolOutput, summary].reduce((sum, n) => sum + Math.ceil(n / 4), 5184 + 77496);
  expect(legacy).toBe(222872);
  const wire = request(history);
  expect(bytes(wire.tools)).toBe(77496 * 4);
  expect(bytes(wire.messages[0])).toBe(5184 * 4);
  const start = performance.now();
  const { advance, finish } = planWindow(
    wire,
    history,
    { epoch: 'scope', generation: 0, intent: 'msg31', recallTool },
    230000,
    'legacy-' + family,
  );
  const covered = advance && checkpoint(history, advance.through, new Set(['msg0', 'msg31']), hash, 0);
  if (!covered) throw new Error('Missing coverage');
  const summaryText = '沿用合成任务约束，继续对照检查结果。';
  const plan = finish({ state: covered.state, summaryText });
  const planningMs = performance.now() - start;
  const { before, after, window, state, selected, receipt } = plan;
  expect(before.estimate).toBeGreaterThan(230000);
  expect(window).toMatchObject({
    eligible: 31,
    covered: 31,
    first: 'msg0',
    last: 'msg30',
    tail: 'msg31',
    reason: null,
  });
  expect(after.total).toBeLessThanOrEqual(103500);
  expect(covered.index.map((p) => [p.seq, p.id])).toEqual(history.slice(0, -1).map((m, i) => [i + 1, m.info.id]));
  expect(state?.counts.receipt).toBe(family === 'text' ? 0 : 30);
  expect(state?.failures).toBe(family === 'toolError' ? 30 : 0);
  expect(receipt.sent).toEqual(['msg31']);
  expect(selected).toContain(recallTool);
  const body = JSON.stringify(plan.body);
  expect(body).not.toContain('合成任务，保留限制');
  expect(body).toContain(summaryText);
  expect(body).toContain('继续');
  expect(body).not.toContain('合成记录');
  expect(body).not.toContain('tool_calls');
  expect(fingerprint(history)).toBe(digest);
  metrics.push({ family, digest, legacy, before, after, window, failures: state?.failures, planningMs });
});
