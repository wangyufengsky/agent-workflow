import { ErrorCode } from '@aw/shared';
import { pino } from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import { host } from '../../core/platform.ts';
import { createRuntimeClient } from './opencode.client.ts';
import type { OpencodeRuntime } from './opencode.runtime.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** 让连接、远端退出和子进程清理分别受控，不依赖真实网络的时序。 */
async function transport() {
  class TestSocket {
    constructor() {
      connecting.resolve(this);
    }
    onopen() {}
    onclose() {}
    close() {}
  }
  const connecting = Promise.withResolvers<TestSocket>();
  const stopping = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  vi.stubGlobal('WebSocket', TestSocket);
  vi.spyOn(host, 'stopTerminalChildren').mockImplementation(async () => {
    stopping.resolve();
    await stopped.promise;
  });
  const directory = '/tmp/project';
  const exits: Array<number | null> = [];
  const live = new Set(['pty_one', 'pty_two']);
  const removals: string[] = [];
  const listeners = new Set<(raw: unknown) => void>();
  const runtime = {
    sdk: () => ({
      pty: {
        create: async () => ({ data: { id: 'pty_one', pid: 123 }, response: { url: 'http://localhost/pty' } }),
        remove: async ({ ptyID }: { ptyID: string }) => {
          removals.push(ptyID);
          live.delete(ptyID);
        },
      },
    }),
    onLost: () => () => undefined,
    onEvent: (listener: (raw: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as OpencodeRuntime;
  const client = createRuntimeClient(runtime, pino({ level: 'silent' }));
  const opening = client.createTerminal({ directory, onData() {}, onExit: (code) => exits.push(code) });
  const socket = await connecting.promise;
  return {
    opening,
    socket,
    live,
    removals,
    exits,
    stopping: stopping.promise,
    stopped: stopped.resolve,
    exit() {
      live.delete('pty_one');
      for (const receive of listeners)
        receive({ directory, payload: { type: 'pty.exited', properties: { id: 'pty_one', exitCode: 12 } } });
    },
  };
}

it('连接未打开就断开，延迟清理后仍释放目标 PTY 并且只通知一次', async () => {
  const t = await transport();
  const rejection = expect(t.opening).rejects.toMatchObject({
    code: ErrorCode.OpencodeRequestFailed,
    details: { operation: 'pty.connect' },
  });
  t.socket.onclose();
  await t.stopping;
  t.stopped();
  await rejection;
  expect([...t.live]).toEqual(['pty_two']);
  expect(t.removals).toEqual(['pty_one']);
  expect(t.exits).toEqual([null]);
});

it('关闭时传输也断开，子进程清理期间不会重复释放', async () => {
  const t = await transport();
  t.socket.onopen();
  const port = await t.opening;
  const closing = port.close();
  await t.stopping;
  t.socket.onclose();
  t.stopped();
  await closing;
  expect(t.removals).toEqual(['pty_one']);
  expect(t.exits).toEqual([null]);
});

it('自然退出后收到关闭通知不再删除 PTY，保留退出码', async () => {
  const t = await transport();
  t.socket.onopen();
  const port = await t.opening;
  t.exit();
  t.socket.onclose();
  await port.close();
  expect(t.removals).toEqual([]);
  expect(t.exits).toEqual([12]);
});
