import { budgetSnapshotSchema, type ContextToolSizes, projectionReceiptSchema } from '@aw/shared';
import { IMAGE_TOKEN_ESTIMATE, type Messages } from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';
import { expect, it, vi } from 'vitest';
import { contextHooks } from './context.ts';

type Params = Parameters<NonNullable<Hooks['chat.params']>>;
function entry(id: string, created = 0): Messages[number] {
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
    parts: [{ id: 'text', type: 'text', sessionID: 's', messageID: id, text: '检查' }],
  };
}

function budgetBridge(limit: { context: number; output: number }, sizes: () => ContextToolSizes) {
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
      return Response.json({ ownerId: 'a', kind: 'assistant', enabled: true, ...sizes() });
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
    return async (m: Messages[number], history: Messages = []) => {
      await hooks['experimental.chat.messages.transform']?.({}, { messages: [...history, m] } as Parameters<
        NonNullable<Hooks['experimental.chat.messages.transform']>
      >[1]);
      await hooks['chat.params']?.(
        {
          sessionID: 's',
          agent: 'test',
          message: m.info,
          model: { providerID: 'p', id: 'm', limit },
        } as unknown as Params[0],
        {} as Params[1],
      );
      return budgetSnapshotSchema
        .omit({ blocked: true })
        .extend({ receipt: projectionReceiptSchema })
        .parse(reports.at(-1));
    };
  }
  return { start, compactions, close: () => fetch.mockRestore() };
}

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
  const bridge = budgetBridge({ context: 10000, output: 1000 }, () => sizes);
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
    return send(next, [
      entry('old'),
      {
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
          tokens: { input: 5000, output: 20, reasoning: 0, cache: { read: 200, write: 0 } },
        },
        parts: [{ id: 'p', type: 'text', text: '继续', sessionID: 's', messageID: 'reply' }],
      },
    ]);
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
