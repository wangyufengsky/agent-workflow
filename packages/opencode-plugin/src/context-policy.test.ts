import type { PluginInput } from '@opencode-ai/plugin';
import { expect, it, vi } from 'vitest';
import { contextHooks } from './context.ts';

it('K01 同目录另一会话关掉接管不能在工具步之间切断已有保护，全部空闲后还原', async () => {
  let enabled = true;
  let windows = 0;
  vi.stubGlobal('fetch', async (input: URL) => {
    if (input.pathname === '/policy') return Response.json({ version: 2, enabled });
    if (input.pathname === '/window') {
      windows++;
      return Response.json({ version: 2, epoch: 'internal', intent: 'u', users: [], generation: 0 });
    }
    return Response.json({ version: 2, accepted: true });
  });
  try {
    const hooks = contextHooks({ directory: '/fixture' } as PluginInput, 'http://fixture.invalid/', 'test');
    const cfg = { model: 'aw/example', compaction: { auto: true, prune: true } };
    await hooks.config?.(cfg);
    const transform = () =>
      hooks['experimental.chat.messages.transform']?.(
        {},
        {
          messages: [
            {
              info: {
                role: 'user',
                sessionID: 'one',
                id: 'u',
                agent: 'build',
                time: { created: 1 },
                model: { providerID: 'aw', modelID: 'example' },
              },
              parts: [],
            },
          ],
        },
      );
    await transform();
    expect(windows).toBe(1);
    enabled = false;
    const other = () => hooks['experimental.session.compacting']?.({ sessionID: 'two' }, { context: [] });
    await expect(other()).rejects.toThrow();
    expect(cfg.compaction).toEqual({ auto: false, prune: false });
    await transform();
    expect(windows).toBe(2);
    await hooks.event?.({ event: { type: 'session.idle', properties: { sessionID: 'one' } } });
    await other();
    expect(cfg.compaction).toEqual({ auto: true, prune: true });
    await transform();
    expect(windows).toBe(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
