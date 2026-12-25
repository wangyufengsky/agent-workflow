import { budgetSnapshotSchema, type ContextToolSizes } from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';
import { expect, it, vi } from 'vitest';
import { contextHooks } from './context.ts';

type Params = Parameters<NonNullable<Hooks['chat.params']>>;
function entry(id: string): Messages[number] {
  return {
    info: {
      role: 'user',
      id,
      sessionID: 's',
      time: { created: Date.now() },
      model: { providerID: 'p', modelID: 'm' },
      agent: 'test',
      tools: { hidden: false },
    },
    parts: [{ id: 'text', type: 'text', sessionID: 's', messageID: id, text: '检查' }],
  };
}
it('按会话更新工具预算，未计量的外部服务不能复制整份应用目录，已知定义和包装只计一次', async () => {
  const limit = { context: 100000, output: 8192 };
  const ctx = {
    directory: '/repo',
    client: { config: { providers: async () => ({ data: { providers: [{ id: 'p', models: { m: { limit } } }] } }) } },
  } as unknown as PluginInput;
  const hooks = contextHooks(ctx, 'http://127.0.0.1/context/', 'test');
  let sizes: ContextToolSizes = { toolCount: 4, toolBytes: 4000, wrapperBytes: 80, nativeToolBytes: 320 };
  const reports: unknown[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/context/scope') {
      if (!url.searchParams.has('sessionId')) return Response.json({ enabled: true, managed: true });
      expect(url.searchParams.get('disabled')).toBe('hidden');
      expect(url.searchParams.get('model')).toBe('p/m');
      return Response.json({ ownerId: 'a', kind: 'assistant', enabled: true, ...sizes });
    }
    expect(url.pathname).toBe('/context/budget');
    reports.push(JSON.parse(String(init?.body)));
    return Response.json({ blocked: false });
  });
  async function send(id: string) {
    const m = entry(id);
    await hooks['experimental.chat.messages.transform']?.({}, { messages: [m] } as Parameters<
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
    return budgetSnapshotSchema.omit({ blocked: true }).parse(reports.at(-1));
  }
  try {
    await hooks.config?.({
      mcp: { first: { type: 'local', command: ['test'] }, second: { type: 'local', command: ['test'] } },
    });
    const initial = await send('one');
    expect(initial).toMatchObject({ toolTokens: 1100, externalTokens: 0, toolSizes: sizes });
    expect(initial.toolSizes?.externalToolBytes).toBeUndefined();
    sizes = { ...sizes, externalToolBytes: 351 };
    const granted = await send('two');
    expect(granted.externalTokens).toBe(88);
    expect(granted.after - initial.after).toBe(88);
    sizes = { toolCount: 1, toolBytes: 800, wrapperBytes: 100, nativeToolBytes: 0, externalToolBytes: 0 };
    const changed = await send('three');
    expect(changed).toMatchObject({ toolTokens: 225, externalTokens: 0, toolSizes: sizes });
  } finally {
    fetch.mockRestore();
  }
});
