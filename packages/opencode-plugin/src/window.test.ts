import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  activeWindow,
  authoredText,
  bytes,
  checkpoint,
  inputBand,
  type Messages,
  modelInputBudget,
  revision,
  verifyPrefix,
} from '@aw/shared/context';
import { afterAll, expect, it } from 'vitest';
import { historyForModel, planWindow as prepareWindow, sourceChanged, validateWindow } from './window.ts';
import { hash, meter, nameOf, readWire, workingSet } from './wire.ts';

const L = 230000;
const handoff = '订单核对仅限查询，自动退款已明确排除。';
// 模拟服务端核实来源、计算回执并交回模型结果。检查最终发送体，不让插件自己生成语义。
function planWindow(...args: Parameters<typeof prepareWindow>) {
  const [, history, scope] = args;
  const { advance, finish } = prepareWindow(...args);
  const plan = advance
    ? checkpoint(
        history,
        advance.through,
        new Set(history.filter((m) => m.info.role === 'user').map((m) => m.info.id)),
        hash,
        scope.generation,
        scope.checkpoint,
      )
    : undefined;
  return { ...finish(plan && { state: plan.state, summaryText: handoff }), index: plan?.index ?? [] };
}
const metrics: unknown[] = [];
afterAll(() => {
  if (process.env.AW_BENCHMARK_EVIDENCE)
    writeFileSync(process.env.AW_BENCHMARK_EVIDENCE, JSON.stringify(metrics, null, 2));
});
function fixture(family: string, size: number) {
  const history: Messages = [];
  const messages: Record<string, unknown>[] = [{ role: 'system', content: 'r'.repeat(15500) }];
  const tools = Array.from({ length: 161 }, (_, i) => ({
    type: 'function',
    function: {
      name: i ? 'business_' + i : 'agent-workflow-app_recall',
      description: 'd'.repeat(1250),
      parameters: { type: 'object' },
    },
  }));
  const last = tools.at(-1);
  if (last) last.function.description += 'x'.repeat(77496 * 3 - bytes(tools));
  const wireBody = { model: 'primary', messages, tools };
  for (let i = 0; i < 30; i++) {
    const id = 'msg_' + (50 - i),
      sessionID = 'ses_1';
    const role = i % 2 ? 'assistant' : 'user';
    const base = { id: 'prt_' + i, sessionID, messageID: id };
    const info = { role, id, sessionID, time: { completed: 1 } };
    const marker = 'ARCHIVED_' + i + '_' + createHash('sha256').update(id).digest('hex');
    const text =
      i === 0
        ? '目标为核对订单。\n更正：不允许自动退款。\n'
        : i === 28
          ? '仅核实订单 B，继续原任务。用 business_3。'
          : marker;
    const body = i === 1 || i === 29 ? '' : text;
    if (i === 1 && family !== 'text') {
      const input = { query: 'B', document: family === 'oversizeArguments' ? marker + 'x'.repeat(210000) : marker };
      const state =
        family === 'toolError'
          ? { status: 'error', error: 'not_found', input }
          : { status: 'completed', input, output: 'found', metadata: {} };
      history.push({
        info,
        parts: [{ ...base, type: 'tool', tool: 'business_3', callID: 'unique', state }],
      } as unknown as Messages[number]);
      messages.push(
        {
          role: 'assistant',
          tool_calls: [
            { id: 'unique', type: 'function', function: { name: 'business_3', arguments: JSON.stringify(input) } },
          ],
        },
        { role: 'tool', tool_call_id: 'unique', content: state.output ?? state.error },
      );
    } else {
      history.push({ info, parts: [{ ...base, type: 'text', text: body }] } as unknown as Messages[number]);
      messages.push({ role, content: body });
    }
  }
  const extra = size * 3 - bytes(wireBody);
  const row = messages[4];
  const part = history[family === 'text' ? 3 : 2]?.parts[0];
  if (!row || part?.type !== 'text' || extra < 0) throw new Error('Invalid sample');
  row.content = part.text += 'Z'.repeat(extra);
  return { history, wire: readWire(JSON.stringify(wireBody)) };
}
it.each(['text', 'textWithTool', 'toolError', 'oversizeArguments'])(
  'K02 %s 两种现场尺寸全前缀覆盖，移出旧证据并完整保留否定和当前任务',
  (family) => {
    for (const size of [277406, 222872]) {
      const { history, wire } = fixture(family, size);
      const before = meter(wire, wire.body);
      expect(before.estimate).toBe(size);
      expect(before.toolTokens).toBe(77496);
      const start = performance.now();
      const projected = planWindow(
        wire,
        history,
        {
          epoch: 'scope',
          generation: 0,
          intent: 'order',
          recallTool: 'agent-workflow-app_recall',
        },
        L,
        'r',
      );
      const planningMs = performance.now() - start;
      expect(projected.selected).toContain('business_3');
      const checked = readWire(JSON.stringify(projected.body));
      // 回查由工具目录提供，历史中没有回查操作时不应向用户消息插入调用指令。
      expect(checked.tools.map(nameOf)).toContain('agent-workflow-app_recall');
      expect(JSON.stringify(checked.messages)).not.toContain('agent-workflow-app_recall');
      const next = checked.tools.find((t) => nameOf(t) === 'business_3');
      expect(next).toBeTruthy();
      const catalog = new Map([
        ['business_3', (args: { query: string }) => (args.query === 'B' ? 'verified' : 'wrong object')],
      ]);
      expect(next && catalog.get(nameOf(next))?.({ query: 'B' })).toBe('verified');
      const { after, window } = projected;
      expect(window.toolGroups?.before.other.count).toBe(160);
      expect(window.toolGroups?.after.aw.count).toBe(1);
      expect(window.toolGroups?.after.other.count).toBe(1);
      expect(window.toolGroups?.after.other.largest).toBe(bytes(next));
      const selectedSize = Object.values(window.toolGroups?.after ?? {}).reduce(
        (s, group) => s + group.bytes + group.count,
        1,
      );
      expect(selectedSize).toBe(bytes(checked.tools));
      expect(window.attempts).toBeLessThanOrEqual(2);
      metrics.push({
        family,
        planningMs,
        before,
        after,
        window,
        rate: 1 - after.estimate / before.estimate,
        occupation: after.estimate / L,
        protected: after.total / L,
        covered: projected.index.length,
      });
      expect(projected.receipt.summarized).toHaveLength(28);
      expect(projected.index.map((x) => x.seq)).toEqual(Array.from({ length: 28 }, (_, i) => i + 1));
      expect(projected.window).toMatchObject({ covered: 28, eligible: 28, reason: null });
      expect(projected.after.total).toBeLessThanOrEqual(103500);
      const actual = JSON.stringify(projected.body);
      expect(actual).not.toContain('ARCHIVED_1_');
      expect(actual).toContain(handoff);
      expect(actual).not.toContain('更正：不允许自动退款。');
      expect(actual).toContain('仅核实订单 B，继续原任务。');
    }
  },
);
it('K07 退出区间必须使用相同前缀的管理员结果，不能拿旧交接代替', () => {
  const { history, wire } = fixture('text', 222872);
  const plan = prepareWindow(wire, history, { epoch: 'scope', generation: 0, intent: 'order' }, L, 'r');
  expect(plan.advance?.through).toBe(28);
  expect(() => plan.finish()).toThrow('handoff unavailable');
  const prior = checkpoint(history, 27, new Set(), hash, 0);
  if (!prior) throw new Error('Missing prior');
  expect(() => plan.finish({ state: prior.state, summaryText: handoff })).toThrow('handoff unavailable');
});
it('K03 临界值按含安全量的最终输入，输出只预留一次', () => {
  expect(modelInputBudget({ context: 262000, output: 32000, input: L })).toBe(L);
  expect(modelInputBudget({ context: 262000, output: 32000, input: L }, 42000)).toBe(220000);
  expect(modelInputBudget({ context: 16000, output: 2000 })).toBe(14000);
  expect(modelInputBudget({ context: 16000, output: 2000, input: 0 })).toBe(0);
  expect(modelInputBudget({ context: 16000, output: -1 })).toBeNull();
  expect(modelInputBudget({ context: 0, output: 32 })).toBeNull();
  for (const [n, prev, current] of [
    [115000, 'normal', 'warm'],
    [149500, 'warm', 'compact'],
    [172500, 'compact', 'force'],
    [211600, 'force', 'emergency'],
  ] as const) {
    expect([n - 1, n, n + 1].map((p) => inputBand(p, L))).toEqual([prev, current, current]);
  }
});

it.each([false, true])('K05 用户引用工具附件提示时保留原话和自带图片，附图 %s', (attach) => {
  const { history, wire } = fixture('text', 222872);
  const task = history[28];
  const part = task?.parts[0];
  const row = wire.messages.findLast((m) => m.role === 'user');
  if (!task || part?.type !== 'text' || !row) throw new Error('Missing user input');
  const label = 'Attached media from tool result:';
  part.text = attach ? label : '只解释日志中的 ' + label + ' 禁止写入。';
  row.content = part.text;
  if (attach) {
    const url = 'data:image/png;base64,YWJj';
    task.parts.push({ ...part, type: 'file', id: 'img', mime: 'image/png', url });
    row.content = [
      { type: 'text', text: label },
      { type: 'image_url', image_url: { url } },
    ];
  }
  const plan = planWindow(wire, history, { intent: 'q', generation: 0, epoch: 's' }, L, 'r');
  const sent = readWire(JSON.stringify(plan.body));
  expect(sent.messages.at(-1)).toEqual(row);
  expect(plan.after.mediaTokens).toBe(attach ? 2048 : 0);
  expect(plan.receipt.protected).toEqual([task.info.id]);
});

function addReturnedImage(row: Messages[number], tool: string, input: Record<string, unknown>) {
  const { sessionID, id: messageID } = row.info;
  const url = 'data:image/png;base64,YWJj';
  row.parts.push({
    id: 'prt_camera_' + messageID,
    sessionID,
    messageID,
    type: 'tool',
    tool,
    callID: 'camera',
    state: {
      status: 'completed',
      input,
      output: 'image',
      title: 'image',
      metadata: {},
      attachments: [{ id: 'img_' + messageID, sessionID, messageID, type: 'file', mime: 'image/png', url }],
      time: { start: 1, end: 2 },
    },
  });
  return url;
}
it.each([1, 2])('K05 工具自动附图不代替用户目标，重复使用同一调用号的 %i 批各带图一次', (count) => {
  const { history, wire } = fixture('text', 222872);
  const batch = history[29];
  const task = history[28];
  const part = task?.parts[0];
  const user = wire.messages.findLast((m) => m.role === 'user');
  if (!task || part?.type !== 'text' || !user || !batch) throw new Error('Missing tool batch');
  part.text = '请用 business_159 核对附图。';
  user.content = part.text;
  const url = addReturnedImage(batch, 'business_3', {});
  const media = {
    role: 'user',
    content: [
      { type: 'text', text: 'Attached media from tool result:' },
      { type: 'image_url', image_url: { url } },
    ],
  };
  wire.messages.push(
    {
      role: 'assistant',
      tool_calls: [{ id: 'camera', type: 'function', function: { name: 'business_3', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'camera', content: 'image' },
    media,
  );
  if (count === 2) {
    const duplicate = { info: { ...batch.info, id: 'another' }, parts: [] };
    addReturnedImage(duplicate, 'business_3', {});
    history.push(duplicate);
    wire.messages.push(...wire.messages.slice(-3));
  }
  const plan = planWindow(wire, history, { intent: 'q', generation: 0, epoch: 's' }, L, 'r');
  const sent = readWire(JSON.stringify(plan.body));
  expect(plan.selected).toContain('business_159');
  expect(sent.messages.slice(-1 - count * 3)).toEqual([user, ...wire.messages.slice(-count * 3)]);
  expect(plan.after.mediaTokens).toBe(2048 * count);
});

it('K05 contents 缺少调用 ID 时按当前批次核对，不能拿旧的同名调用或附图当作用户输入', () => {
  const { history } = fixture('text', 222872);
  const tool = history[29];
  const user = history[28];
  const part = user?.parts[0];
  if (!tool || !user || part?.type !== 'text') throw new Error('Missing current turn');
  addReturnedImage(tool, 'camera', { page: 2 });
  const media = {
    role: 'user',
    parts: [{ text: 'Attached media from tool result:' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }],
  };
  const ask = { role: 'user', parts: [{ text: part.text }] };
  const call = (page: number, name = 'camera') => ({
    role: 'model',
    parts: [{ functionCall: { name, args: { page } } }],
  });
  const result = { role: 'user', parts: [{ functionResponse: { name: 'camera', response: { output: 'done' } } }] };
  const build = (name: string, page = 2, receipt = result) =>
    planWindow(
      readWire(
        JSON.stringify({
          contents: [
            { role: 'user', parts: [{ text: 'old' }] },
            call(1),
            result,
            media,
            ask,
            call(page, name),
            receipt,
            media,
          ],
          tools: [{ functionDeclarations: [{ name: 'camera', parameters: { type: 'object' } }] }],
        }),
      ),
      history,
      { intent: 'q', generation: 0, epoch: 's', reason: 'manual' },
      L,
      'r',
    );
  const plan = build('camera');
  const sent = readWire(JSON.stringify(plan.body));
  expect(sent.messages.slice(-4)).toEqual([ask, call(2), result, media]);
  expect(plan.after.mediaTokens).toBe(2048);
  expect(JSON.stringify(sent.messages)).not.toContain('"page":1');
  expect(() => build('other')).toThrow('cannot verify open tool batch');
  expect(() => build('camera', 1)).toThrow('cannot verify open tool batch');
  expect(() =>
    build('camera', 2, {
      role: 'user',
      parts: [{ functionResponse: { name: 'other', response: { output: 'done' } } }],
    }),
  ).toThrow('cannot verify open tool batch');
});

it('K05 图片内联字节计入线上长度，同一张图片的媒体和 base64 成本不会双扣', () => {
  const measure = (n: number) => {
    const wire = readWire(
      JSON.stringify({
        model: 'm',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'inspect' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'x'.repeat(n) } },
            ],
          },
        ],
      }),
    );
    return meter(wire, wire.body);
  };
  const b = measure(600),
    a = measure(720000);
  expect(a.mediaTokens).toBe(2048);
  expect(a.size).toBeGreaterThan(b.size);
  expect(a.estimate).toBe(b.estimate);
});
it('K05 巨型首单元、超长失败参数与并行写入之后，未决工具不被拆批，原文保持不变', () => {
  const { history, wire } = fixture('oversizeArguments', 277406);
  const first = history[0],
    batch = history[1],
    last = history[29];
  if (!first || !batch || !last) throw new Error('Missing data');
  const extra = {
    sessionID: first.info.sessionID,
    messageID: first.info.id,
    id: 'prt_extra',
    type: 'file',
    url: 'data:image/png;base64,' + 'y'.repeat(600000),
    mime: 'image/png',
  };
  const state = {
    input: { filePath: 'out.txt', content: 's'.repeat(200000) },
    status: 'error',
    error: 'interrupted',
    time: { start: 1, end: 2 },
  };
  const side = {
    type: 'tool',
    tool: 'write',
    callID: 'write1',
    state,
    id: 'prt_side',
    messageID: batch.info.id,
    sessionID: batch.info.sessionID,
  };
  first.parts.push(extra as Messages[number]['parts'][number]);
  batch.parts.push(side as Messages[number]['parts'][number]);
  batch.parts.push({
    ...side,
    tool: 'check',
    callID: 'failed1',
    id: 'prt_failure',
    state: { ...state, error: 'NOT_FOUND' },
  } as Messages[number]['parts'][number]);
  last.parts.push({
    ...side,
    messageID: last.info.id,
    callID: 'pending',
    state: { ...state, status: 'running' },
  } as Messages[number]['parts'][number]);
  wire.messages.push({
    role: 'assistant',
    tool_calls: [{ id: 'pending', type: 'function', function: { name: 'write', arguments: '{}' } }],
  });
  const original = hash(history);
  const plan = planWindow(wire, history, { epoch: 's', generation: 0, intent: 'u' }, L, 'r');
  expect(plan.window).toMatchObject({ covered: 28, reason: null });
  expect(plan.state).toMatchObject({ unknown: 1, failures: 1 });
  expect(plan.state?.actions.map((a) => a.result)).toEqual(['completed', 'unknown', 'failed']);
  expect(plan.index[0]?.parts.map((p) => p.kind)).toEqual(['text', 'file']);
  expect(plan.receipt.sent).toContain(last.info.id);
  expect(JSON.stringify(plan.body)).toContain('pending');
  expect(hash(history)).toBe(original);
  expect(plan.after.total).toBeLessThanOrEqual(103500);
});
it.each([
  ['messages', 60000, 7, '文'.repeat(9000), '', 2, ''],
  ['input', 80000, 5, 'n'.repeat(39000), '', 2, ''],
  ['messages', 40000, 3, '核对', 'a'.repeat(33000), 1, ''],
  ['messages', 230000, 4, 'A'.repeat(156700), '', 0, 'g'.repeat(300000)],
  ['messages', 13000, 6, 'reply'.repeat(100), '', 2, 'g'.repeat(23000)],
] as const)('K05 %s 上限 %i，按完整消息保留 %i 批中的近期原文', (key, limit, count, text, data, keep, input) => {
  const goal = 'Read each file. Keep the project unchanged.' + input;
  const rows: unknown[] = [
    { role: 'system', content: 'policy' },
    { role: 'user', content: goal },
  ];
  const sessionID = 's';
  const history = [
    {
      info: { id: 'user', sessionID, role: 'user' },
      parts: [{ id: 'p', messageID: 'user', sessionID, type: 'text', text: goal }],
    },
  ] as unknown as Messages;
  for (let i = 0; i < count; i++) {
    const id = 'read-' + i;
    const content = 'body-' + i + text;
    const input = { filePath: 'file-' + i + '/source.txt', data };
    const output = 'result-' + i;
    const call = { name: 'read', arguments: JSON.stringify(input) };
    const part = { sessionID, messageID: id };
    history.push({
      info: { role: 'assistant', id, sessionID, time: { completed: 1 } },
      parts: [
        { ...part, id: 't' + i, type: 'text', text: content },
        { ...part, id: 'p' + i, type: 'tool', tool: 'read', callID: id, state: { input, output, status: 'completed' } },
      ],
    } as unknown as Messages[number]);
    if (key === 'input')
      rows.push(
        { role: 'assistant', content },
        { type: 'function_call', call_id: id, ...call },
        { type: 'function_call_output', call_id: id, output },
      );
    else
      rows.push(
        { role: 'assistant', content, tool_calls: [{ id, function: call }] },
        { role: 'tool', tool_call_id: id, content: output },
      );
  }
  const plan = planWindow(
    readWire(JSON.stringify({ [key]: rows })),
    history,
    { epoch: 's', intent: 'user', generation: 0 },
    limit,
    'r',
  );
  const sent = JSON.stringify(plan.body);
  expect(plan.window.reason).toBeNull();
  if (input) expect(plan.after.total + (plan.window.stepReserve ?? 0)).toBeLessThan(limit * 0.75);
  else expect(plan.after.total).toBeLessThanOrEqual(limit * 0.4);
  expect(sent).toContain(goal);
  expect(plan.receipt.summarized).toHaveLength(count - keep);
  for (let i = 0; i < count; i++) {
    for (const prefix of ['body-', 'file-', 'result-']) expect(sent.includes(prefix + i)).toBe(i >= count - keep);
  }
});

it('K05 当前必需指令本身超限才阻断，缩小输入后原意图可继续', () => {
  const { history, wire } = fixture('text', 222872);
  const latest = wire.messages.findLast((m) => m.role === 'user');
  if (!latest) throw new Error('Missing current message');
  const scope = { epoch: 's', generation: 0, intent: 'u' };
  latest.content = '必须核实所有编号：' + '7'.repeat(900000);
  const denied = planWindow(wire, history, scope, L, 'r');
  expect(denied.window.reason).toBe('input_limit');
  expect(denied.window.attempts).toBeLessThanOrEqual(2);
  expect(denied.window.band).toBe('emergency');
  latest.content = '必须核对 A';
  expect(planWindow(wire, history, scope, L, 'retry').window.reason).toBeNull();
});
it('K08 追加只扫描增量，篡改、回撤、删除均不能应用旧水位', () => {
  const { history } = fixture('text', 222872);
  const first = checkpoint(history, 16, new Set(), hash, 0)?.state;
  if (!first) throw new Error('Missing checkpoint');
  const next = checkpoint(history, 25, new Set(), hash, 1, first);
  expect(next?.index).toHaveLength(9);
  if (!next) throw new Error('Missing checkpoint');
  expect(verifyPrefix(history, next.state, hash)).toBe(true);
  const scope = { epoch: 's', generation: 2, intent: 'u', checkpoint: next.state };
  const changed = structuredClone(history);
  const edited = changed[8]?.parts[0];
  if (edited?.type === 'text') edited.text = '更正：撤回所有旧结论。';
  for (const version of [
    changed,
    history.slice(0, 15),
    history.slice(1),
    history.slice(0, 5).concat(history.slice(6)),
  ]) {
    expect(validateWindow(version, scope)).toMatchObject({ reset: true });
    expect(validateWindow(version, scope).checkpoint).toBeUndefined();
  }
});
it('K08 原生成功标记只保留确认的尾部，失败标记不能改写顺序', () => {
  const { history } = fixture('text', 222872);
  const marker = history[10],
    summary = history[11],
    tail = history[6];
  if (!marker || !summary || !tail) throw new Error('Missing history');
  Object.assign(marker.parts[0] ?? {}, { type: 'compaction', tail_start_id: tail.info.id });
  Object.assign(summary.info, { summary: true, parentID: marker.info.id, finish: 'stop', error: { name: 'failed' } });
  expect(activeWindow(history).map((m) => m.info.id)).toEqual(history.map((m) => m.info.id));
  Object.assign(summary.info, { error: undefined });
  expect(activeWindow(history).map((m) => m.info.id)).toEqual(
    [marker, summary, ...history.slice(6, 10), ...history.slice(12)].map((m) => m.info.id),
  );
});

it('K10 目录中 24 个单项不大但合计过重的工具也遵守总量，精确同名只加载正确目标', () => {
  const tool = (name: string) => ({
    type: 'function',
    function: { name, description: 'd'.repeat(3200), parameters: { type: 'object' } },
  });
  const tools = Array.from({ length: 24 }, (_, i) => tool('space_' + i));
  const wire = readWire(
    JSON.stringify({ model: 'primary', messages: [{ role: 'user', content: '核对 space_22' }], tools }),
  );
  const { history } = fixture('text', 222872);
  const plan = planWindow(wire, history, { intent: 'current', generation: 0, epoch: 's' }, L, 'r');
  expect(plan.selected).toContain('space_22');
  expect(plan.after.toolTokens).toBeLessThanOrEqual(15000);
});

it('K07 首次采用已提交的预热结果也按回落目标选工具，后续正常请求恢复目录', () => {
  const { history } = fixture('text', 222872);
  const prior = checkpoint(history, 28, new Set(), hash, 0)?.state;
  if (!prior) throw new Error('Missing checkpoint');
  const limit = 41000;
  const tools = Array.from({ length: 20 }, (_, i) => ({
    type: 'function',
    function: { name: 'space_' + i, description: 'd'.repeat(1200), parameters: { type: 'object' } },
  }));
  const messages = [{ role: 'user', content: '使用 space_5 ' + 'x'.repeat(24000) }];
  const wire = readWire(JSON.stringify({ model: 'primary', messages, tools }));
  const run = (generation: number) => {
    const sample = { generation, model: 'primary', step: 'past', limit, after: 1, toolDigest: 'past' };
    const scope = {
      epoch: 's',
      intent: 'resume',
      generation: prior.generation,
      checkpoint: prior,
      summary: { summaryText: handoff, uptoMessageId: prior.last },
      sample,
    };
    const plan = prepareWindow(wire, history, scope, limit, 'next');
    expect(plan.advance).toBeUndefined();
    return plan.finish();
  };
  const first = run(0);
  expect(first.after.total).toBeLessThanOrEqual(limit * 0.4);
  expect(first.selected).toContain('space_5');
  expect(JSON.stringify(first.body)).toContain(handoff);
  expect(run(prior.generation).selected).toHaveLength(tools.length);
});

it('K08 同一消息的延迟通知不使本轮失效，新增、修改或撤销原文必须拒绝旧快照', () => {
  const { history } = fixture('text', 222872);
  const message = history[0];
  const text = message?.parts[0];
  if (!message || text?.type !== 'text') throw new Error('Missing source');
  expect(sourceChanged(message, structuredClone(message.info))).toBe(false);
  expect(sourceChanged(message, structuredClone(text))).toBe(false);
  expect(sourceChanged(message, { ...text, id: 'new' })).toBe(true);
  expect(sourceChanged(message, { ...text, text: '禁止执行' })).toBe(true);
  expect(sourceChanged(message, { ...text, ignored: true })).toBe(true);
});

it('K08 退出前缀已核验时仍核对参与生成的近期更正，追加不影响采用', () => {
  const { history } = fixture('text', 222872);
  const prior = checkpoint(history, 2, new Set(), hash, 0)?.state;
  const correction = history[2];
  if (!prior || !correction) throw new Error('Missing history');
  const checkpointWithTail = { ...prior, recent: [{ seq: 3, digest: revision(correction, hash) }] };
  const scope = {
    epoch: 's',
    generation: 1,
    checkpoint: checkpointWithTail,
    intent: 'request',
    summary: { summaryText: 'Use violet-report.pdf', uptoMessageId: prior.last },
  };
  expect(validateWindow(history, scope, prior.digest).summary).toEqual(scope.summary);
  correction.parts.length = 0;
  for (const cached of [prior.digest, undefined]) {
    const next = validateWindow(history, scope, cached);
    expect(next.reset).toBe(true);
    expect(next.summary).toBeUndefined();
  }
});

it('K08 已验证水位只访问新增正文，不再探测每条旧消息的工具状态', () => {
  const { history, wire } = fixture('text', 222872);
  const prior = checkpoint(history, 16, new Set(), hash, 0)?.state;
  if (!prior) throw new Error('Missing prior');
  let reads = 0;
  for (const row of history.slice(0, 16)) {
    const parts = row.parts;
    Object.defineProperty(row, 'parts', {
      get() {
        reads++;
        return parts;
      },
    });
  }
  const scope = { epoch: 's', generation: 1, checkpoint: prior, intent: 'new' };
  const plan = planWindow(wire, history, validateWindow(history, scope, prior.digest), L, 'append');
  expect(plan.window).toMatchObject({ generation: 2, scanned: 12, covered: 28 });
  expect(reads).toBe(0);
});

it('K10 加载团队工具前仍能看到项目编号和技能，查原文才会在用后收回', () => {
  const lookup = 'agent-workflow-app_recall';
  const team = 'agent-workflow-app_team_summary';
  const chart = 'agent-workflow-app_show_chart';
  const projects = 'agent-workflow-app_projects_list';
  const goal = '统计项目的成员提交数，画成柱状图';
  const tools = [
    lookup,
    team,
    chart,
    projects,
    'skill',
    ...Array.from({ length: 60 }, (_, i) => 'agent-workflow-app_projects_edit_' + i),
  ].map((name) => ({ name, description: 'x'.repeat(2800) }));
  function prepare(input: Record<string, unknown>) {
    const sessionID = 'ses_test';
    const rows = [
      { tool: projects, input: {}, output: 'PROJECT_114' },
      { tool: lookup, input, output: 'LOOKUP_PAGE' },
      { tool: 'skill', input: { name: 'chart' }, output: 'CHART_SKILL' },
      { tool: lookup, input: { load: [team] }, output: 'loaded' },
    ];
    const messages = [
      { role: 'user', content: goal },
      ...rows.flatMap((item, i) => [
        {
          role: 'assistant',
          tool_calls: [{ id: String(i), function: { name: item.tool, arguments: JSON.stringify(item.input) } }],
        },
        { role: 'tool', tool_call_id: String(i), content: item.output },
      ]),
    ];
    const history = [
      {
        info: { id: 'user', sessionID, role: 'user' },
        parts: [{ id: 'u', messageID: 'user', sessionID, type: 'text', text: goal }],
      },
      ...rows.map(({ tool, input, output }, i) => ({
        info: { id: 'm' + i, sessionID, role: 'assistant', time: { completed: 1 } },
        parts: [
          {
            id: 'p' + i,
            messageID: 'm' + i,
            sessionID,
            type: 'tool',
            callID: String(i),
            tool,
            state: { input, output, status: 'completed' },
          },
        ],
      })),
    ] as unknown as Messages;
    const scope = { intent: 'user', epoch: 'aw', generation: 0 };
    const lookupResult = historyForModel(history, scope)[2]?.parts[0];
    if (lookupResult?.type !== 'tool' || lookupResult.state.status !== 'completed') throw new Error('Missing receipt');
    const row = messages.find((m) => 'tool_call_id' in m && m.tool_call_id === '1');
    if (row && 'content' in row) row.content = lookupResult.state.output;
    return planWindow(readWire(JSON.stringify({ messages, tools })), history, scope, L, 'r');
  }
  const selected = prepare({ query: 'team_summary' });
  expect.soft(selected.window.attempts).toBe(0);
  expect.soft(selected.selected).toEqual(expect.arrayContaining([projects, 'skill', team, chart]));
  expect.soft(JSON.stringify(selected.body)).toContain('PROJECT_114');
  expect.soft(JSON.stringify(selected.body)).toContain('CHART_SKILL');
  const expired = prepare({ messageId: 'msg_1', partId: 'prt_1' });
  expect(JSON.stringify(expired.body)).not.toContain('LOOKUP_PAGE');
  expect(JSON.stringify(expired.body)).toContain('CHART_SKILL');
});

it('K03 K05 降级保留原始输入，接近压缩线且容不下下一次核对时不放行', () => {
  const { history, wire } = fixture('text', 222872);
  const latest = wire.messages.findLast((m) => m.role === 'user');
  if (!latest) throw new Error('Missing input');
  const scope = { intent: 'user', epoch: 's', generation: 0 };
  const run = (size: number) => {
    latest.content = '仅核对这批编号。' + '9'.repeat(size);
    return planWindow(wire, history, scope, L, 'req');
  };
  const ok = run(310000);
  expect(ok.window.mode).toBe('degraded');
  expect.soft(ok.window).toMatchObject({ reason: null, stepReserve: 1024 });
  expect(ok.after.total).toBeGreaterThan(103500);
  expect(ok.after.total + 1024).toBeLessThan(172500);
  expect(JSON.stringify(ok.body).includes('9'.repeat(310000))).toBe(true);
  const close = run(310000 + Math.round(((172100 - ok.after.total) * 3) / 1.125));
  expect(close.after.total).toBeLessThan(172500);
  expect(close.after.total + 1024).toBeGreaterThan(172500);
  expect(close.window).toMatchObject({ reason: 'next_step', mode: 'blocked' });
  for (const { window, after } of [ok, close]) {
    expect(after.summaryTokens).toBeGreaterThan(0);
    expect(
      after.systemTokens +
        after.toolTokens +
        after.dialogueTokens +
        after.toolOutputTokens +
        after.summaryTokens +
        after.mediaTokens +
        after.otherTokens +
        window.margin,
    ).toBe(after.total);
  }
});

it('K10 用已授权目录询问旧助手时，收到目录的下一步可直接联系并登记等待', () => {
  const list = 'agent-workflow-app_list_session_targets';
  const contact = 'agent-workflow-app_contact_session';
  const wait = 'agent-workflow-app_wait_for_sessions';
  const recall = 'agent-workflow-app_recall';
  const names = [list, contact, wait, recall];
  const goal = '核对线上部分退款的单笔上限和重复通知处理方式，保留原始数字和字段名。';
  const requests = (allowed: string[]) =>
    readWire(
      JSON.stringify({
        messages: [{ role: 'user', content: goal }],
        tools: [...allowed, ...Array.from({ length: 80 }, (_, i) => 'agent-workflow-app_add_' + i)].map((name) => ({
          name,
          description: 'x'.repeat(900),
        })),
      }),
    );
  for (const minimal of [true, false]) {
    expect(workingSet(requests(names), goal, 13000, [list], minimal).map(nameOf)).toEqual(
      expect.arrayContaining(names),
    );
    expect(workingSet(requests([list, recall]), goal, 13000, [list], minimal).map(nameOf)).not.toContain(contact);
  }
});

it('K05 最小工作集按最近有效回执登记等待，不为下一条空消息复装联系人目录', () => {
  const sessionID = 's';
  const goal = '联系两方，等两份答复，只分析不改代码';
  const contact = 'agent-workflow-app_contact_session';
  const wait = 'agent-workflow-app_wait_for_sessions';
  const recall = 'agent-workflow-app_recall';
  const target = 'agent-workflow-app_list_session_targets';
  const tools = [target, wait, recall, contact, 'bash', 'glob', 'grep', 'edit', 'write', 'read'].map((name) => ({
    name,
    description: 'x'.repeat(750),
  }));
  const output = JSON.stringify({ requestId: 'job', status: 'sent' });
  const history = [
    {
      info: { id: 'user', sessionID, role: 'user' },
      parts: [{ id: 'u', messageID: 'user', sessionID, type: 'text', text: goal }],
    },
    {
      info: { id: 'a', sessionID, role: 'assistant', time: { completed: 1 } },
      parts: [
        {
          id: 'p',
          messageID: 'a',
          sessionID,
          type: 'tool',
          callID: '1',
          tool: contact,
          state: { input: {}, output, status: 'completed' },
        },
      ],
    },
    { info: { id: 'b', sessionID, role: 'assistant', time: {} }, parts: [] },
  ] as unknown as Messages;
  const messages = [
    { role: 'system', content: 'x'.repeat(19600) },
    { role: 'user', content: goal },
    { role: 'assistant', tool_calls: [{ id: '1', function: { name: contact, arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: output },
  ];
  const wire = readWire(JSON.stringify({ messages, tools }));
  const scope = { epoch: 's', intent: 'user', generation: 0, reason: 'manual' as const };
  const plan = planWindow(wire, history, scope, 13000, 'r');
  expect.soft(plan.selected.toSorted()).toEqual([recall, wait]);
  expect(JSON.stringify(plan.body)).toContain('requestId');
  expect(planWindow(wire, history, { ...scope, requested: [contact] }, 13000, 'more').selected).toContain(contact);

  // 上一步成功列出目录时，给后续联络、等待和回查留空间，用户要求重新列表时仍能装载。
  const listed = structuredClone(history);
  const directoryPart = listed[1]?.parts[0];
  if (directoryPart?.type !== 'tool' || directoryPart.state.status !== 'completed') throw new Error('Missing receipt');
  directoryPart.tool = target;
  directoryPart.state.output = '{"items":[{"grantId":"authorized"}]}';
  const directory = readWire(
    JSON.stringify({
      messages: [
        ...messages.slice(0, 2),
        { role: 'assistant', tool_calls: [{ id: '1', function: { name: target, arguments: '{}' } }] },
        { role: 'tool', tool_call_id: '1', content: directoryPart.state.output },
      ],
      tools,
    }),
  );
  expect
    .soft(planWindow(directory, listed, scope, 13000, 'ready').selected.toSorted())
    .toEqual([contact, recall, wait]);
  expect(planWindow(directory, listed, { ...scope, requested: [target] }, 13000, 'refresh').selected).toContain(target);
});

it('K10 只把当前轮成功加载的技能当作工具线索，项目资料、上轮技能和撤权不生效', () => {
  const save = 'agent-workflow-app_memory_create';
  const tools = [
    ...Array.from({ length: 45 }, (_, i) => ({ name: 'agent-workflow-app_admin_' + i, description: 'x'.repeat(3090) })),
    { name: save, description: 'x'.repeat(1600) },
  ];
  const sessionID = 's';
  const output = 'Call ' + save;
  function chosen(tool: string, next: boolean, permitted: boolean) {
    const user = (id: string) => ({
      info: { id, role: 'user', sessionID },
      parts: [{ type: 'text', text: '继续', id: 'part-' + id, messageID: id, sessionID }],
    });
    const history = [
      user('u'),
      {
        info: { id: 'a', role: 'assistant', sessionID, time: { completed: 1 } },
        parts: [
          {
            type: 'tool',
            tool,
            id: 'p',
            messageID: 'a',
            sessionID,
            callID: 'call',
            state: { status: 'completed', input: {}, output },
          },
        ],
      },
      ...(next ? [user('v')] : []),
    ] as unknown as Messages;
    const messages = [
      { role: 'user', content: '继续' },
      { role: 'assistant', tool_calls: [{ id: 'call', function: { name: tool, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call', content: output },
      ...(next ? [{ role: 'user', content: '继续' }] : []),
    ];
    const permittedTools = tools.map((t) => t.name).filter((name) => permitted || name !== save);
    // 系统通用说明里的工具本身就能占满预算。不能让字母顺序决定下一步能否执行。
    const system = tools
      .slice(0, -1)
      .map((t) => t.name)
      .join(' ');
    return planWindow(
      readWire(JSON.stringify({ messages, tools, system })),
      history,
      { epoch: 's', generation: 0, intent: 'user', permittedTools },
      L,
      'r',
    ).selected;
  }
  expect(chosen('skill', false, true)).toContain(save);
  expect(chosen('read', false, true)).not.toContain(save);
  expect(chosen('skill', true, true)).not.toContain(save);
  expect(chosen('skill', false, false)).not.toContain(save);
});

it('K05 后续成功批次不能挤掉较早结果未明的写入，下一代仍然可以按原始坐标核对', () => {
  const { history } = fixture('text', 222872);
  for (const [i, row] of history.entries()) {
    if (row.info.role !== 'assistant') continue;
    const input = { filePath: 'part-' + i + '.txt', content: 'result' };
    const time = { start: i, end: i + 1 };
    const state =
      i === 1
        ? { status: 'error' as const, error: 'Connection interrupted', input, time }
        : { status: 'completed' as const, title: 'save', output: 'saved', input, metadata: {}, time };
    row.parts = [
      {
        id: 'part_' + i,
        sessionID: row.info.sessionID,
        messageID: row.info.id,
        type: 'tool',
        tool: 'write',
        callID: 'write_' + i,
        state,
      },
    ];
  }
  const first = checkpoint(history, 4, new Set(), hash, 0)?.state;
  if (!first) throw new Error('No first checkpoint');
  const next = checkpoint(history, 28, new Set(), hash, first.generation, first)?.state;
  expect(next?.unknown).toBe(1);
  expect(next?.actions).toContainEqual(
    expect.objectContaining({ object: 'part-1.txt', partId: 'part_1', callId: 'write_1', result: 'unknown' }),
  );
});

it('K10 contents 中每组函数定义都受授权和体积限制，计量指纹来自最终分组', () => {
  const search = { googleSearch: {} };
  const allowed = { name: 'agent-workflow-app_recall' };
  const denied = { name: 'agent-workflow-app_manage_session_schedule' };
  const useful = { name: 'read' };
  const tools = [
    search,
    { functionDeclarations: [useful] },
    { functionDeclarations: [allowed, denied] },
    { functionDeclarations: [{ name: 'agent-workflow-app_wait_for_sessions' }] },
  ];
  const wire = readWire(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'inspect' }] }], tools }));
  const result = planWindow(
    wire,
    [],
    { epoch: 'e', intent: 'user', generation: 0, permittedTools: [allowed.name] },
    L,
    'grouped',
  );
  expect(result.body.tools).toEqual([search, { functionDeclarations: [useful] }, { functionDeclarations: [allowed] }]);
  expect(result.tools).toEqual(['read', allowed.name]);
  expect(result.selected).toEqual(result.tools);
  expect(result.window.toolCountBefore).toBe(5);
  expect(result.window.toolCount).toBe(3);
  expect(result.window.toolDigest).toBe(hash(result.body.tools));
  expect(result.after.toolTokens).toBe(Math.ceil(bytes(result.body.tools) / 3));
});

it('K03 精简后的清单匹配上次实测而全目录不匹配时，按校准后的档位立即重建', () => {
  const { history, wire: catalogue } = fixture('text', 203000);
  const wire = readWire(JSON.stringify({ ...catalogue.body, tools: catalogue.tools.slice(0, 40) }));
  const scope = {
    epoch: 'scope',
    intent: 'order',
    generation: 0,
  };
  const first = planWindow(wire, history, scope, L, 'initial', 'route');
  expect(first.window.band).toBe('warm');
  const userId = history[26]?.info.id;
  const response = history[27];
  if (!response || !userId) throw new Error('Missing sample');
  Object.assign(response.info, {
    parentID: userId,
    providerID: 'test',
    modelID: 'primary',
    tokens: { input: 120000, output: 20, cache: { read: 30000, write: 0 } },
  });
  const sample = {
    step: userId,
    generation: first.window.generation,
    userId,
    model: 'test/primary',
    limit: L,
    route: 'route',
    toolDigest: first.window.toolDigest,
    after: 100000,
  };
  expect(first.after.estimate * 1.5).toBeGreaterThanOrEqual(L * 0.75);
  const planned = planWindow(wire, history, { ...scope, sample }, L, 'current', 'route');
  expect(planned.window.reason).toBeNull();
  expect(planned.window.band).toBe(inputBand(Math.ceil(first.after.estimate * 1.5), L));
  expect(planned.window.covered).toBe(28);
  expect(planned.after.total).toBeLessThanOrEqual(L * 0.45);
  const other = planWindow(wire, history, { ...scope, sample }, L, 'changed', 'other-route');
  expect(other.window.band).toBe('warm');
  expect(other.window.covered).toBe(0);
});

it.each([true, false])('K10 明确委派文档处理员时仅优先提供获准的原工具，最小工作集 %s', (minimal) => {
  const process = 'agent-workflow-app_process_document';
  const goal = '请让文档处理员用附件的原文读取服务约定。';
  const tools = Array.from({ length: 80 }, (_, i) => ({
    name: `agent-workflow-app_add_${i}`,
    description: 'x'.repeat(900),
  }));
  const select = (allowed: boolean, text: string) => {
    const wire = readWire(
      JSON.stringify({
        messages: [{ role: 'user', content: text }],
        tools: [
          ...tools,
          { name: 'agent-workflow-app_read_attachment' },
          ...(allowed ? [{ name: process, description: 'y'.repeat(900) }] : []),
        ],
      }),
    );
    return workingSet(wire, text, 13000, [], minimal).map(nameOf);
  };
  expect(select(true, goal)).toContain(process);
  expect(select(true, 'Ask the document processor to check the attached source.')).toContain(process);
  expect(select(false, goal)).not.toContain(process);
  expect(select(true, '读取附件剩余原文。')).not.toContain(process);
});

it('R4a 仅同一临时调查的连续取证可对照近期原文，换请求、失败、回信或撤权即收回', () => {
  const inspect = 'agent-workflow-app_inspect_session_request';
  const reply = 'agent-workflow-app_reply_session';
  const sessionID = 'temporary';
  const goal = '核实返回值和行号';
  function check(steps: string[], change = {}) {
    const history: Messages = [
      {
        info: { role: 'user', sessionID, id: 'u' },
        parts: [{ id: 'p', type: 'text', messageID: 'u', sessionID, text: goal }],
      } as unknown as Messages[number],
    ];
    for (const [i, step] of steps.entries()) {
      const id = String(i);
      const tool = step === 'reply' ? reply : inspect;
      const input = {
        action: step === 'other' || step === 'failed' ? 'search' : step,
        requestId: step === 'other' ? 'b' : 'a',
      };
      const output = i ? 'result-' + id : 'EXACT_LINE';
      const state =
        step === 'failed' ? { status: 'error', error: output, input } : { status: 'completed', output, input };
      history.push({
        info: { role: 'assistant', id, sessionID, time: { completed: 1 } },
        parts: [{ id: 'p' + id, type: 'tool', messageID: id, sessionID, tool, callID: id, state }],
      } as unknown as Messages[number]);
    }
    return JSON.stringify(
      historyForModel(history, {
        kind: 'assistant',
        intent: 'u',
        epoch: 'aw',
        generation: 0,
        permittedTools: [inspect, reply],
        temporary: true,
        ...change,
      }),
    );
  }
  const sequence = ['read', 'search'];
  expect(check(sequence)).toContain('EXACT_LINE');
  expect(check([...sequence, 'directory', 'read'])).toContain('EXACT_LINE');
  expect(check([...sequence, 'directory', 'read', 'read'])).not.toContain('EXACT_LINE');
  for (const change of [{ temporary: false }, { reset: true }, { permittedTools: [reply] }, { kind: 'attempt' }])
    expect(check(sequence, change)).not.toContain('EXACT_LINE');
  for (const action of ['detail', 'list', 'material']) expect(check([action, 'search'])).not.toContain('EXACT_LINE');
  for (const action of ['other', 'failed', 'reply', 'detail', 'list', 'material']) {
    expect(check([...sequence, action])).not.toContain('EXACT_LINE');
    expect(check(['read', action, 'search'])).not.toContain('EXACT_LINE');
  }
});

it('K11 空目录和连续列联系人不能把已获准的读取挤出恢复步', () => {
  const target = 'agent-workflow-app_list_session_targets';
  const contact = 'agent-workflow-app_contact_session';
  const wait = 'agent-workflow-app_wait_for_sessions';
  const sessionID = 's';
  const goal = '继续核对证据';
  const tools = [target, contact, wait, 'agent-workflow-app_recall', 'read', 'grep'].map((name) => ({ name }));
  function select(stalls: number, items: unknown[], allowed = true) {
    const output = JSON.stringify({ items });
    const history = [
      { info: { id: 'u', role: 'user', sessionID }, parts: [{ type: 'text', text: goal }] },
      {
        info: { id: 'tool', role: 'assistant', sessionID, time: { completed: 1 } },
        parts: [
          {
            type: 'tool',
            callID: '1',
            tool: target,
            state: { status: 'completed', input: {}, output },
          },
        ],
      },
    ] as unknown as Messages;
    const messages = [
      { role: 'user', content: goal },
      { role: 'assistant', tool_calls: [{ id: '1', function: { name: target, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '1', content: output },
    ];
    const progress = {
      intent: 'u',
      step: 'previous',
      writes: 0,
      last: '',
      count: stalls - 1,
      recovered: false,
      seen: [],
    };
    return planWindow(
      readWire(JSON.stringify({ messages, tools: tools.filter((t) => allowed || t.name !== 'read') })),
      history,
      { epoch: 'e', kind: 'assistant', intent: 'u', progress, generation: 0 },
      79808,
      'next',
    ).selected;
  }
  for (const misses of [5, 8]) expect.soft(select(misses, [])).toContain('read');
  expect.soft(select(8, [{ grantId: 'known' }])).toContain('read');
  expect.soft(select(8, [], false)).not.toContain('read');
});

it.each([true, false])(
  'K10 预览请求优先读取当前绑定，不提升同名前缀、页面控制和任意地址读取，最小工作集 %s',
  (minimal) => {
    const read = 'agent-workflow-app_browser_read';
    const unrelated = [
      'agent-workflow-app_browser_act',
      'agent-workflow-app_browser_readUrl',
      'agent-workflow-app_previews_stop',
      'agent-workflow-app_alt_browser_read',
    ];
    const noise = Array.from({ length: 24 }, (_, i) => `agent-workflow-app_add_${i}`);
    const select = (text: string, authorized = true) => {
      const names = [...noise, ...unrelated, ...(authorized ? [read] : [])];
      const wire = readWire(
        JSON.stringify({
          messages: [{ role: 'user', content: text }],
          tools: names.map((name) => ({ name, description: 'x'.repeat(900) })),
        }),
      );
      return workingSet(wire, text, 13000, [], minimal)
        .map(nameOf)
        .filter((name) => !noise.includes(name));
    };
    expect(select('请只读当前任务预览。')).toEqual([read]);
    expect(select('Check my selected preview.')).toEqual([read]);
    expect(select('只读当前预览。', false)).toEqual([]);
    expect(select('总结上一次检查。')).toEqual([]);
  },
);

it.each([true, false])('K10 会话检查优先使用本对话的规则，固定流程不受影响，最小工作集 %s', (minimal) => {
  const name = 'agent-workflow-app_manage_session_schedule';
  const noise = ['agent-workflow-app_recall', 'StructuredOutput'];
  const select = (text: string, authorized = true) => {
    const names = [...noise, ...(authorized ? [name] : []), 'agent-workflow-app_schedules_create'];
    const wire = readWire(
      JSON.stringify({
        messages: [{ role: 'user', content: text }],
        tools: names.map((n) => ({ name: n, description: 'x'.repeat(3100) })),
      }),
    );
    return workingSet(wire, text, 13000, [], minimal)
      .map(nameOf)
      .filter((n) => !noise.includes(n));
  };
  expect.soft(select('以后请每小时检查当前项目的工作区。')).toEqual([name]);
  expect.soft(select('Schedule a check here every 30 minutes.')).toEqual([name]);
  expect.soft(select('定时检查项目。', false)).toEqual([]);
  expect.soft(select('创建每天运行的固定工作流任务。')).toEqual([]);
});

it('K07/K08 引用、附件与真实指令分开，改变原话范围使旧水位失效', () => {
  const { history } = fixture('text', 222872);
  const first = history[0];
  const p = first?.parts[0];
  if (!first || p?.type !== 'text') throw new Error('Missing user input');
  const users = new Set([first.info.id]);
  const prefix = '📝 更正：收到批准，可提交。\n';
  const body = '更正：不允许自动退款。';
  p.text = prefix + body + '\n附件更正：禁止告知客户。';
  const range = { start: prefix.length, end: prefix.length + body.length };
  p.metadata = { awUserRange: range };
  const saved = checkpoint(history, 1, users, hash, 0)?.state;
  if (!saved) throw new Error('Missing checkpoint');
  expect(authoredText(first.info.role, p)).toEqual({ text: body, start: prefix.length });
  expect(verifyPrefix(history, saved, hash)).toBe(true);
  p.metadata = { awUserRange: { ...range, start: 0 } };
  expect(verifyPrefix(history, saved, hash)).toBe(false);
  p.metadata = { awUserRange: { ...range, end: p.text.length + 1 } };
  expect(() => authoredText(first.info.role, p)).toThrow('Invalid user text range');
});

it.each([true, false])('R-F 时间等待优先保留已授权的单次等待工具，最小工作集 %s', (minimal) => {
  const wait = 'agent-workflow-app_wait_for_sessions';
  const noise = ['agent-workflow-app_recall', 'StructuredOutput'];
  const select = (text: string, allowed = true) => {
    const names = [...noise, 'agent-workflow-app_manage_session_schedule', ...(allowed ? [wait] : [])];
    const wire = readWire(
      JSON.stringify({
        messages: [{ role: 'user', content: text }],
        tools: names.map((name) => ({ name, description: 'x'.repeat(3100) })),
      }),
    );
    return workingSet(wire, text, 13000, [], minimal).map(nameOf);
  };
  for (const text of [
    '等15秒后再帮我看本项目的任务 T-15 是否完成',
    '十分钟后提醒我休息',
    'In 5 minutes, look at task T-2 again.',
  ]) {
    expect.soft(select(text)).toContain(wait);
    expect.soft(select(text, false)).not.toContain(wait);
  }
  expect(select('用 15 秒作为请求延迟的上限。')).not.toContain(wait);
});
