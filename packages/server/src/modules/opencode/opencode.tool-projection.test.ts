import {
  TranscriptEntryKind as K,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
} from '@aw/shared';
import { historySize, type Messages } from '@aw/shared/context';
import { describe, expect, it } from 'vitest';
import { fold } from './opencode.compaction-batches.ts';
import { OpencodeEventType, ToolCallStatus as S } from './opencode.events.ts';
import { type AppToolEvent, createAppToolProjection } from './opencode.tool-projection.ts';

const wrapper = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL;
const ref = { conversationId: 'chat', sessionId: 'native', callId: 'call' };
const payload = { name: 'gitReviews_start', args: { target: { kind: 'working' } } };
const approval = { ...ref, ...payload, input: { id: 'project', ...payload.args } };
const full = MCP_ASSISTANT_TOOL_PREFIX + payload.name;
function event(status: AppToolEvent['status'], changes: Partial<AppToolEvent> = {}): AppToolEvent {
  return {
    type: OpencodeEventType.Tool,
    sessionId: ref.sessionId,
    messageId: 'message',
    partId: 'part',
    callId: ref.callId,
    tool: wrapper,
    status,
    input: payload,
    ...changes,
  };
}
function capture(isDeferred = (name: string) => name === payload.name || name === 'gitReviews_list') {
  const entries: Array<{ owner: string; event: AppToolEvent }> = [];
  const projection = createAppToolProjection({
    isDeferred,
    emit: (owner, event) => entries.push({ owner, event }),
  });
  const observe = (e: AppToolEvent, owner = ref.conversationId) => projection.project(owner, e);
  return { projection, observe, entries, events: () => entries.map(({ event }) => event) };
}

describe('已登记的应用工具投影', () => {
  it('运行中只等待接收记录，补全参数后写入同一个原生调用，允许桥接注入标识和重复事件', () => {
    const { projection, observe, entries, events } = capture();
    const running = event(S.Running);
    observe(event(S.Pending));
    observe(running);
    observe(running);
    expect(entries).toHaveLength(0);
    projection.verified(approval);
    expect(events()).toMatchObject([{ tool: full, input: approval.input, status: S.Running }]);
    projection.verified(approval);
    const done = event(S.Completed, {
      input: { ...payload, [MCP_CALL_ARG]: ref.callId, [MCP_SESSION_ARG]: ref.sessionId },
      output: '{"status":"needs_confirmation"}',
    });
    observe(done);
    observe(done);
    observe(running);
    expect(events()).toMatchObject([
      { tool: full, callId: ref.callId, messageId: running.messageId, partId: running.partId },
      { tool: full, status: S.Completed, callId: ref.callId, output: done.output },
    ]);
    expect(running.input).toEqual(payload);
    expect(done.tool).toBe(wrapper);
    expect(done.input[MCP_CALL_ARG]).toBe(ref.callId);
  });

  it.each([true, false])('原生终态先于 running 且注册在终态之后为 %s 时仍只出现一次调用和原始错误', (late) => {
    const { projection, observe, events } = capture();
    const failed = event(S.Error, { error: 'GIT_REVIEW_TARGET_UNAVAILABLE' });
    if (!late) projection.verified(approval);
    observe(failed);
    if (late) projection.verified(approval);
    observe(event(S.Running));
    observe(failed);
    expect(events()).toMatchObject([
      { tool: full, input: approval.input, status: S.Running },
      { tool: full, status: S.Error, error: failed.error },
    ]);
    expect(events()[0]).not.toHaveProperty('error');
  });

  it('同名同参的不同调用不能合并，跨会话或原生会话不能借用业务身份', () => {
    const { projection, observe, entries } = capture();
    projection.verified(approval);
    observe(event(S.Running), 'other');
    observe(event(S.Completed, { sessionId: 'other' }));
    expect(entries).toEqual([]);
    observe(event(S.Completed));
    projection.verified({ ...approval, callId: 'second' });
    observe(event(S.Completed, { callId: 'second' }));
    expect(entries.map(({ owner, event }) => [owner, event.callId, event.status])).toEqual([
      ['chat', 'call', S.Running],
      ['chat', 'call', S.Completed],
      ['chat', 'second', S.Running],
      ['chat', 'second', S.Completed],
    ]);
  });

  it.each([
    'app_call',
    'app_tools',
    'gitReviews.start',
    'gitReviews_start ',
    'gitReviews_start\n',
    full,
    '',
    '__proto__',
  ])('即使误登记非法、嵌套或带前缀的名称 %j 也不投影为业务调用', (name) => {
    const { projection, observe, events } = capture(() => true);
    projection.verified({ ...approval, name });
    observe(event(S.Error, { input: { name, args: payload.args }, error: 'INVALID_TOOL' }));
    expect(events()).toMatchObject([
      { tool: wrapper, input: {}, status: S.Running },
      { tool: wrapper, status: S.Error, error: 'INVALID_TOOL' },
    ]);
  });

  it('只信注册表的已校验参数，不接受绑错的真实操作、身份或被替换的内层入参', () => {
    for (const input of [
      { ...payload, name: 'gitReviews_list' },
      { ...payload, [MCP_SESSION_ARG]: 'other' },
      { ...payload, [MCP_CALL_ARG]: 'other' },
      { ...payload, args: { target: { kind: 'commit' } } },
      { ...payload, args: { ...payload.args, [MCP_CALL_ARG]: ref.callId } },
    ]) {
      const { projection, observe, events } = capture();
      projection.verified(approval);
      observe(event(S.Completed, { input, output: 'wrong owner' }));
      expect(events()).toMatchObject([{ tool: wrapper }, { tool: wrapper, status: S.Error }]);
      expect(events()[1]).not.toHaveProperty('output');
    }
  });

  it('参错提示只标注已获准且与终态匹配的工具，仍保留通用入口和空参数', () => {
    const { projection, observe, events } = capture();
    observe(event(S.Running));
    projection.rejected(ref, payload);
    observe(event(S.Error, { error: 'VALIDATION_FAILED' }));
    expect(events()).toMatchObject([
      { tool: wrapper, status: S.Running },
      { tool: wrapper, status: S.Error, validationTool: full },
    ]);
    for (const item of events()) expect(item.input).toEqual({});
    for (const terminal of [
      event(S.Error, { input: { ...payload, name: 'gitReviews_list' } }),
      event(S.Error, { input: { ...payload, args: {} } }),
      event(S.Error, { input: { ...payload, [MCP_CALL_ARG]: 'other' } }),
      event(S.Completed, { output: 'not approved' }),
    ]) {
      const wrong = capture();
      wrong.projection.rejected(ref, payload);
      wrong.observe(terminal);
      expect(wrong.events()[1]).toMatchObject({ tool: wrapper, status: S.Error });
      expect(wrong.events()[1]).not.toHaveProperty('validationTool');
    }
  });

  it('错误的入口、未授权及迟到的登记不能制造业务成功', () => {
    const { projection, observe, events } = capture(() => false);
    observe(event(S.Running));
    projection.rejected(ref);
    projection.verified(approval);
    observe(event(S.Error, { error: 'MCP_TOOL_NOT_ALLOWED' }));
    expect(events()).toMatchObject([
      { tool: wrapper, input: {} },
      { tool: wrapper, error: 'MCP_TOOL_NOT_ALLOWED' },
    ]);
    expect(events()[0]?.input).toEqual({});
    expect(events()[1]).not.toHaveProperty('validationTool');
    const invalid = capture(() => false);
    invalid.projection.verified(approval);
    invalid.observe(event(S.Error, { error: 'blocked' }));
    expect(invalid.events()).toMatchObject([{ tool: wrapper }, { tool: wrapper, status: S.Error }]);
  });

  it('停止只影响对应会话的在途调用，原回执迟到不会覆盖中断，下一次调用仍可继续', () => {
    const { projection, observe, events } = capture();
    projection.verified(approval);
    observe(event(S.Running));
    projection.stop(ref);
    observe(event(S.Completed, { output: 'late' }));
    projection.verified({ ...approval, callId: 'next' });
    observe(event(S.Completed, { callId: 'next', output: 'ok' }));
    expect(events()).toMatchObject([
      { tool: full, status: S.Running },
      { tool: full, status: S.Error },
      { tool: full, callId: 'next', status: S.Running },
      { tool: full, callId: 'next', output: 'ok' },
    ]);
    projection.close(ref);
    observe(event(S.Running));
    projection.clear();
    expect(events().filter((e) => e.tool === full)).toHaveLength(4);
  });

  it('旧直连、定义发现和普通工具不拆包，不转发原生调用', () => {
    const { observe, events } = capture();
    for (const tool of [full, MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS, 'edit', 'external_app_call']) {
      const raw = event(S.Running, { tool });
      observe(raw);
      expect(events().at(-1)).toBe(raw);
    }
  });
});

it('前一条登记与回放参数冲突时不能改名，循环和携带内部元数据的参数禁止通过', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const args of [cycle, { [MCP_SESSION_ARG]: ref.sessionId }, { [MCP_CALL_ARG]: ref.callId }]) {
    const { projection, observe, events } = capture();
    projection.verified({ ...approval, args });
    observe(event(S.Error, { input: { name: payload.name, args }, error: 'MCP_TOOL_NOT_ALLOWED' }));
    expect(events()).toMatchObject([{ tool: wrapper }, { tool: wrapper, status: S.Error }]);
  }
  const { projection, observe, events } = capture();
  projection.verified(approval);
  projection.verified({ ...approval, name: 'gitReviews_list' });
  observe(event(S.Completed));
  expect(events()).toMatchObject([{ tool: full }, { tool: full, status: S.Completed }]);
});

it('不完整的运行中输入不能替换已核实参数，回执 ID 变化不得误报成功', () => {
  const { projection, observe, entries, events } = capture();
  projection.verified(approval);
  observe(event(S.Running, { input: {} }));
  expect(entries).toEqual([]);
  observe(event(S.Running));
  observe(event(S.Completed, { partId: 'unrelated', output: 'do not attach' }));
  expect(events()).toMatchObject([{ tool: full }, { tool: full, status: S.Error, partId: 'part' }]);
  expect(events()[1]).not.toHaveProperty('output');
});

it('展示层不改写模型消息，压缩仍将原生工具名、入参与对应结果放在同一片段', async () => {
  const raw = event(S.Completed, { output: 'review evidence' });
  const part = {
    type: 'tool',
    id: raw.partId,
    tool: raw.tool,
    callID: raw.callId,
    state: { status: raw.status, input: raw.input, output: raw.output },
  };
  const messages = [{ info: { role: 'assistant', id: raw.messageId }, parts: [part] }] as unknown as Messages;
  const before = historySize(messages);
  const { projection, observe, events } = capture();
  projection.verified(approval);
  observe(raw);
  expect(events()[1]?.tool).toBe(full);
  const summary = await fold(messages, {
    system: 'handoff',
    previous: undefined,
    inputLimit: 8192,
    summarize: async (text) => text,
    resplit: () => {
      throw new Error('Unexpected resplit');
    },
  });
  expect(summary).toContain(
    JSON.stringify({ partId: 'part', tool: wrapper, input: payload, output: 'review evidence' }),
  );
  expect(historySize(messages)).toEqual(before);
  expect(part.callID).toBe(ref.callId);
});

it('旧消息的回执不能吞掉相同调用 ID 的新消息，注册后变更业务入参也不影响展示', () => {
  const events: AppToolEvent[] = [];
  const projection = createAppToolProjection({
    isDeferred: (name) => name === payload.name,
    history: () => [
      {
        seq: 1,
        ts: 1,
        messageId: 'old',
        kind: K.ToolResult,
        data: { callId: ref.callId, tool: full, status: S.Completed, output: 'old' },
      },
    ],
    emit: (_owner, e) => events.push(e),
  });
  const verified = structuredClone(approval);
  projection.verified(verified);
  verified.input.id = 'mutated';
  projection.project(ref.conversationId, event(S.Completed, { output: 'current' }));
  expect(events).toMatchObject([
    { tool: full, input: approval.input },
    { tool: full, output: 'current' },
  ]);
});

it('丢失运行时只中断已有调用，不把缺少接收记录的输出认作业务结果', () => {
  const { projection, observe, events } = capture();
  projection.verified(approval);
  observe(event(S.Running));
  observe(event(S.Completed, { sessionId: 'other', output: 'not verified' }));
  projection.clear();
  expect(events()).toMatchObject([
    { tool: full, status: S.Running },
    { tool: full, status: S.Error },
    { tool: wrapper, status: S.Running },
    { tool: wrapper, status: S.Error },
  ]);
  expect(JSON.stringify(events())).not.toContain('not verified');
});

it('加载过历史后也拒绝跨原生事件顺序的旧调用 ID，不能把回执补齐误当成新的写请求', () => {
  const projection = createAppToolProjection({
    isDeferred: (name) => name === payload.name,
    history: () => [
      {
        seq: 1,
        ts: 1,
        messageId: 'old',
        kind: K.ToolResult,
        data: { callId: ref.callId, tool: full, status: S.Completed, output: 'old' },
      },
    ],
    emit: () => {},
  });
  projection.project(ref.conversationId, event(S.Running, { callId: 'other' }));
  expect(projection.consumed(ref)).toBe(true);
  expect(projection.consumed({ ...ref, callId: 'fresh' })).toBe(false);
});

it('补回执只认同一调用的完整终态，旧参数可原样核对，缺省值必须经注册表还原', () => {
  const name = 'decks_list';
  const tool = MCP_ASSISTANT_TOOL_PREFIX + name;
  const input = { limit: 20 };
  for (const [raw, valid] of [
    [{ name, args: input }, true],
    [{ name, args: {} }, true],
    [{ name, args: { limit: 10 } }, false],
    [{ name, args: null }, false],
    [{ name: 'gitReviews_list', args: {} }, false],
    [{ name, args: {}, [MCP_SESSION_ARG]: 'other' }, false],
    [{ name, args: {}, [MCP_CALL_ARG]: 'other' }, false],
    [{ name, args: { [MCP_CALL_ARG]: 'other' } }, false],
  ] as const) {
    const events: AppToolEvent[] = [];
    const projection = createAppToolProjection({
      isDeferred: (tool) => tool === name,
      history: () => [
        { seq: 1, ts: 1, messageId: 'message', kind: K.ToolCall, data: { tool, callId: ref.callId, input } },
      ],
      historyInput: (tool, args) => {
        expect(tool).toBe(name);
        // 模拟新版契约已经不接受旧参数，保留已记录调用的精确匹配。
        expect(args).not.toEqual(input);
        return { ...input, ...args };
      },
      emit: (_id, e) => events.push(e),
    });
    projection.project(ref.conversationId, event(S.Running, { input: { name, args: {} } }));
    expect(projection.consumed(ref)).toBe(true);
    expect(events).toEqual([]);
    projection.project(ref.conversationId, event(S.Completed, { input: raw, output: 'receipt' }));
    projection.close(ref);
    expect(events, JSON.stringify(raw)).toMatchObject([
      valid ? { tool, input, status: S.Completed, output: 'receipt' } : { tool, status: S.Error },
    ]);
    if (!valid) expect(events[0]).not.toHaveProperty('output');
  }
});
