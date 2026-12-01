import { once } from 'node:events';
import { connect } from 'node:net';
import { OPERATION_CONTRACTS } from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../test/helpers/app.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

describe('应用组装', () => {
  it('关闭服务时回收尚未发送 HTTP 请求的桌面预连接', async () => {
    const accepted = once(t.app.server.server, 'connection');
    const socket = connect(t.port, '127.0.0.1');
    try {
      await accepted;
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
      await Promise.all([closed, t.app.close()]);
    } finally {
      socket.destroy();
    }
  });

  it('关闭预连接时，已经交给处理器的请求仍能正常响应', async () => {
    await t.close();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t = await createTestApp({
      routes(server) {
        server.get('/in-flight', async () => {
          entered.resolve();
          await release.promise;
          return 'done';
        });
      },
    });
    const response = fetch(`http://127.0.0.1:${t.port}/in-flight`);
    await entered.promise;
    const accepted = once(t.app.server.server, 'connection');
    const socket = connect(t.port, '127.0.0.1');
    try {
      await accepted;
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
      const stopping = t.app.close();
      await closed;
      release.resolve();
      expect(await (await response).text()).toBe('done');
      await stopping;
    } finally {
      release.resolve();
      socket.destroy();
    }
  });

  it('shared 中的每个操作契约都已实现并挂载', async () => {
    const res = await t.request({ url: '/operations' });
    const mounted = res.json().items.map((o: { id: string }) => o.id);
    expect(mounted.sort()).toEqual(OPERATION_CONTRACTS.map((c) => c.id).sort());
  });
});
