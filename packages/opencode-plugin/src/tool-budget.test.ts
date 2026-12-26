import { budgetSnapshotSchema, CacheMissReason, type ContextToolSizes, projectionReceiptSchema } from '@aw/shared';
import { cacheUsage, IMAGE_TOKEN_ESTIMATE, type Messages } from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';
import { expect, it, vi } from 'vitest';
import { contextHooks } from './context.ts';

type Params = Parameters<NonNullable<Hooks['chat.params']>>;
function entry(id: string, created = 0, text = '检查'): Messages[number] {
  return {
    info: {
      role: 'user',
      id,
      sessionID: 's',
      time: { created },
      model: { providerID: 'p', modelID: 'm' },
      agent: 'test',
      tools: { hidden: false },
    },
    parts: [{ id: 'text', type: 'text', sessionID: 's', messageID: id, text }],
  };
}

function reply(input: number): Messages[number] {
  return {
    info: {
      id: 'reply',
      role: 'assistant',
      sessionID: 's',
      parentID: 'old',
      time: { created: 1, completed: 2 },
      agent: 'test',
      mode: 'test',
      providerID: 'p',
      modelID: 'm',
      path: { cwd: '/repo', root: '/repo' },
      cost: 0,
      tokens: { input, output: 20, reasoning: 0, cache: { read: 200, write: 0 } },
    },
    parts: [{ id: 'p', type: 'text', text: '继续', sessionID: 's', messageID: 'reply' }],
  };
}

function budgetBridge(
  limit: { context: number; output: number },
  sizes: () => ContextToolSizes & { toolDigests?: string[] },
  lastToolInput?: string,
) {
  const ctx = {
    directory: '/repo',
    client: { config: { providers: async () => ({ data: { providers: [{ id: 'p', models: { m: { limit } } }] } }) } },
  } as unknown as PluginInput;
  const reports: unknown[] = [];
  const compactions: unknown[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/context/scope') {
      if (!url.searchParams.has('sessionId')) return Response.json({ enabled: true, managed: true });
      expect(url.searchParams.get('disabled')).toBe('hidden');
      expect(url.searchParams.get('model')).toBe('p/m');
      return Response.json({ ownerId: 'a', kind: 'assistant', enabled: true, lastToolInput, ...sizes() });
    }
    if (url.pathname === '/context/compact') {
      compactions.push(JSON.parse(String(init?.body)));
      return Response.json({ id: 'h', boundaryMessageId: 'reply', summaryText: '保留目标', createdAt: 3 });
    }
    expect(url.pathname).toBe('/context/budget');
    reports.push(JSON.parse(String(init?.body)));
    return Response.json({ blocked: false });
  });
  async function start(config: Parameters<NonNullable<Hooks['config']>>[0] = {}) {
    const hooks = contextHooks(ctx, 'http://127.0.0.1/context/', 'test');
    await hooks.config?.(config);
    return async (
      m: Messages[number],
      history: Messages = [],
      system = ['fixed'],
      model = { providerID: 'p', npm: '@ai-sdk/openai-compatible' },
      options: Record<string, unknown> = {},
    ) => {
      await hooks['experimental.chat.messages.transform']?.({}, { messages: [...history, m] } as Parameters<
        NonNullable<Hooks['experimental.chat.messages.transform']>
      >[1]);
      const input = {
        sessionID: 's',
        agent: 'test',
        message: m.info,
        model: { providerID: model.providerID, id: 'm', api: { npm: model.npm }, limit },
      } as unknown as Params[0];
      await hooks['experimental.chat.system.transform']?.(input, { system });
      await hooks['chat.params']?.(input, { options, temperature: 0, topK: 0, topP: 1, maxOutputTokens: undefined });
      return budgetSnapshotSchema
        .omit({ blocked: true })
        .extend({ receipt: projectionReceiptSchema })
        .parse(reports.at(-1));
    };
  }
  return { start, compactions, reports, close: () => fetch.mockRestore() };
}

it('按系统与工具内容区分等长替换，历史摘要排除本轮输入与消息时间，账单与回复对应', async () => {
  let digest = 'one';
  const bridge = budgetBridge({ context: 100000, output: 2048 }, () => ({
    toolCount: 1,
    toolBytes: 100,
    wrapperBytes: 10,
    toolDigests: [digest],
  }));
  try {
    const send = await bridge.start();
    const a = await send(entry('old', 1, 'first'));
    expect(a).toMatchObject({
      cacheMissReason: CacheMissReason.FirstTurn,
      cacheHitRate: null,
      cacheRead: null,
      cacheWrite: null,
    });
    const bill = reply(600);
    if (bill.info.role !== 'assistant') throw new Error('Expected a model bill');
    bill.info.tokens.cache.write = 200;
    const b = await send(entry('next', 3, 'new'), [entry('old', 1, 'first'), bill]);
    expect(b).toMatchObject({
      cacheMissReason: CacheMissReason.Stable,
      systemHash: a.systemHash,
      toolsHash: a.toolsHash,
      cacheRead: 200,
      cacheWrite: 200,
      inputTokens: 600,
      cacheHitRate: 0.2,
    });
    expect(b.historyPrefixHash).not.toBe(a.historyPrefixHash);
    const c = await send(entry('third', 4, 'changed'), [entry('old', 0, 'first'), bill], ['other']);
    expect(c).toMatchObject({
      cacheMissReason: CacheMissReason.SystemChanged,
      historyPrefixHash: b.historyPrefixHash,
      cacheHitRate: null,
    });
    digest = 'two';
    const d = await send(entry('last'), [entry('old', 0, 'later'), bill], ['other']);
    expect(d.cacheMissReason).toBe(CacheMissReason.ToolsChanged);
    expect(d.historyPrefixHash).not.toBe(c.historyPrefixHash);
    expect(cacheUsage(0, 0, 0).cacheHitRate).toBeNull();
    expect(JSON.stringify(bridge.reports)).not.toMatch(/"first"|fixed|other|"changed"/);
  } finally {
    bridge.close();
  }
});

it('仅原生 OpenAI 适配器设置会话稳定的匿名键，保留已有选项，预算回执不含键', async () => {
  const bridge = budgetBridge({ context: 100000, output: 2048 }, () => ({
    toolCount: 0,
    toolBytes: 0,
    wrapperBytes: 0,
  }));
  try {
    const send = await bridge.start();
    const native = { providerID: 'openai', npm: '@ai-sdk/openai' };
    const a: Record<string, unknown> = {},
      b: Record<string, unknown> = {},
      other: Record<string, unknown> = {};
    await send(entry('u1'), [], [], native, a);
    await send(entry('u2'), [], [], native, b);
    await send(entry('u3'), [], [], { providerID: 'openai', npm: '@ai-sdk/openai-compatible' }, other);
    expect(a.promptCacheKey).toMatch(/^[a-f0-9]{64}$/);
    expect(b).toEqual(a);
    expect(other).toEqual({});
    const configured = { promptCacheKey: 'configured' };
    await send(entry('u4'), [], [], native, configured);
    expect(configured.promptCacheKey).toBe('configured');
    expect(JSON.stringify(bridge.reports)).not.toContain(a.promptCacheKey);
  } finally {
    bridge.close();
  }
});

it('按会话更新工具预算，未计量的外部服务不能复制整份应用目录，已知定义和包装只计一次', async () => {
  let sizes: ContextToolSizes = { toolCount: 4, toolBytes: 4000, wrapperBytes: 80, nativeToolBytes: 320 };
  const bridge = budgetBridge({ context: 100000, output: 8192 }, () => sizes);
  try {
    const send = await bridge.start({
      mcp: { first: { type: 'local', command: ['test'] }, second: { type: 'local', command: ['test'] } },
    });
    const initial = await send(entry('one'));
    expect(initial).toMatchObject({ toolTokens: 1100, externalTokens: 0, toolSizes: sizes });
    expect(initial.toolSizes?.externalToolBytes).toBeUndefined();
    sizes = { ...sizes, externalToolBytes: 351 };
    const granted = await send(entry('two'));
    expect(granted.externalTokens).toBe(88);
    expect(granted.after - initial.after).toBe(88);
    sizes = { toolCount: 1, toolBytes: 800, wrapperBytes: 100, nativeToolBytes: 0, externalToolBytes: 0 };
    const changed = await send(entry('three'));
    expect(changed).toMatchObject({ toolTokens: 225, externalTokens: 0, toolSizes: sizes });
    expect(bridge.compactions).toEqual([]);
  } finally {
    bridge.close();
  }
});

it('同模型重启后按未计费图片触发一次交接，上一轮账单内的可见工具不重复加到阈值', async () => {
  const sizes = { toolCount: 2, toolBytes: 3500, wrapperBytes: 220, nativeToolBytes: 281, externalToolBytes: 0 };
  // 插件重启，服务端仍有同一模型、目录和输入边界的回执。
  const bridge = budgetBridge({ context: 10000, output: 1000 }, () => sizes, 'old');
  async function restart(images: number) {
    const send = await bridge.start();
    const next = entry('next', 4);
    for (let i = 0; i < images; i++) {
      next.parts.push({
        id: `img${i}`,
        type: 'file',
        sessionID: 's',
        messageID: 'next',
        mime: 'image/png',
        url: `data:image/png;base64,${'AAAA'.repeat(30000)}`,
      });
    }
    return send(next, [entry('old'), reply(5000)]);
  }
  try {
    // 可用窗口 8000，旧账单含缓存和定义共 5200。重复计入 1000 的定义会让第一张图误触发。
    expect(await restart(1)).toMatchObject({
      toolTokens: 1000,
      mediaTokens: IMAGE_TOKEN_ESTIMATE,
      receipt: { anchor: null },
    });
    expect(bridge.compactions).toEqual([]);
    expect(await restart(2)).toMatchObject({
      toolTokens: 1000,
      mediaTokens: IMAGE_TOKEN_ESTIMATE * 2,
      receipt: { anchor: 'reply', summarized: ['old'] },
    });
    expect(bridge.compactions).toEqual([{ directory: '/repo', sessionId: 's', ownerId: 'a', model: 'p/m' }]);
  } finally {
    bridge.close();
  }
});

const largeWindow = { context: 128000, output: 8192 };
const currentTools = { toolCount: 13, toolBytes: 8264, wrapperBytes: 1000, nativeToolBytes: 16354 };
const nextRequest = () => entry('next', 4, 'y'.repeat(18000));
const history = (input: number) => [entry('old', 0, 'x'.repeat(168000)), reply(input)];

it.each([
  { reason: '服务端重启', lastToolInput: undefined, externalToolBytes: 0 },
  { reason: '回执来自其他请求', lastToolInput: 'another-request', externalToolBytes: 0 },
  { reason: '外部定义未知', lastToolInput: 'old', externalToolBytes: undefined },
])('冷启动后不因旧版全量账单提前压缩（$reason）', async ({ lastToolInput, externalToolBytes }) => {
  const bridge = budgetBridge(largeWindow, () => ({ ...currentTools, externalToolBytes }), lastToolInput);
  try {
    // 升级前按 254 项应用工具发出，账单接近可用的 100608。相同角色的新请求只需约 53000。
    const send = await bridge.start({ mcp: { external: { type: 'local', command: ['test'] } } });
    expect(await send(nextRequest(), history(96600))).toMatchObject({
      toolTokens: 6405,
      externalTokens: 0,
      calibrated: false,
      receipt: { anchor: null, sent: ['old', 'reply', 'next'] },
    });
    expect(bridge.compactions).toEqual([]);
  } finally {
    bridge.close();
  }
});

it('重启后同一角色新增大量可见工具，旧账单不能掩盖当前开销', async () => {
  const bridge = budgetBridge(largeWindow, () => ({ ...currentTools, externalToolBytes: 200001 }));
  try {
    const send = await bridge.start();
    expect(await send(nextRequest(), history(52000))).toMatchObject({
      toolTokens: 6405,
      externalTokens: 50000,
      receipt: { anchor: 'reply', summarized: ['old'] },
    });
    expect(bridge.compactions).toEqual([{ directory: '/repo', sessionId: 's', ownerId: 'a', model: 'p/m' }]);
  } finally {
    bridge.close();
  }
});

it('小窗口首问即便预计超窗，也不把尚未发送的新问题当作历史摘要', async () => {
  const bridge = budgetBridge({ context: 11000, output: 1024 }, () => currentTools);
  try {
    const send = await bridge.start();
    const first = await send(entry('original', 0, '归档证据'.repeat(2250) + ' LAST_BYTE'));
    expect(first.after).toBeGreaterThan(8326);
    expect(first.toolTokens).toBe(6405);
    expect(first.receipt.sent).toEqual(['original']);
    expect(bridge.compactions).toEqual([]);
  } finally {
    bridge.close();
  }
});
