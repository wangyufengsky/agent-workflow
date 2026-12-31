import { AppError, ErrorCode, type TerminalUpdate } from '@aw/shared';
import { WebSocket as AuthenticatedSocket } from 'undici';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { host } from '../../core/platform.ts';
import type { OpencodeRuntime } from './opencode.runtime.ts';

type OpenTerminal = {
  directory: string;
  onData: (chunk: string) => void;
  onExit: (code: number | null) => void;
};
export type TerminalPort = {
  currentDirectory: () => Promise<string | undefined>;
  write: (text: string) => void;
  update: (fields: Pick<TerminalUpdate, 'title' | 'size'>) => Promise<void>;
  close: () => Promise<void>;
};
type Request = <T>(operation: string, call: () => Promise<T>) => Promise<T>;
const exited = z.object({
  payload: z.object({ type: z.literal('pty.exited'), properties: z.object({ id: z.string(), exitCode: z.number() }) }),
});
const options = { throwOnError: true } as const;

/** 仅后端连接本机终端，二进制帧是 OpenCode 的回放游标。 */
export function terminalClient(runtime: OpencodeRuntime, request: Request, log: Logger) {
  return async ({ directory, onData, onExit }: OpenTerminal): Promise<TerminalPort> => {
    const sdk = runtime.sdk();
    const connection = runtime.external;
    const { data, response } = await request('pty.create', () =>
      sdk.pty.create(
        {
          directory,
          cwd: directory,
          env: {
            OPENCODE_CONFIG_CONTENT: '',
            OPENCODE_SERVER_PASSWORD: '',
          },
        },
        options,
      ),
    );
    const ref = { directory, ptyID: data.id };
    // 创建期间切换连接时，旧连接可能已完成清理。只释放刚刚创建的终端。
    if (connection?.events.signal.aborted) {
      await request('pty.remove', () => sdk.pty.remove(ref, { ...options, signal: AbortSignal.timeout(3000) }));
      throw new AppError(ErrorCode.OpencodeNotReady, 'OpenCode disconnected while opening terminal');
    }
    connection?.terminals.set(data.id, directory);
    let done = false;
    let cleanup: Promise<void> | undefined;
    let socket: WebSocket | AuthenticatedSocket | undefined;
    function end(exitCode: number | null) {
      if (done) return;
      done = true;
      offEvent();
      offLost();
      socket?.close();
      onExit(exitCode);
    }
    const offEvent = runtime.onEvent((raw) => {
      const parsed = exited.safeParse(raw);
      if (parsed.success && parsed.data.payload.properties.id === data.id) end(parsed.data.payload.properties.exitCode);
    });
    // 运行时先通知失联，再按登记表移除终端。自然退出由连接的事件处理器撤销登记。
    const offLost = runtime.onLost(() => end(null));
    async function remove() {
      try {
        await request('pty.remove', async () => {
          try {
            // 共享服务的进程由宿主负责，AW 只能移除自己创建的终端。
            if (!connection) await host.stopTerminalChildren(data.pid);
          } finally {
            // 等待子进程时可能已收到自然退出或运行时断开的通知。
            if (!done) {
              await sdk.pty.remove(ref, options);
              connection?.terminals.delete(data.id);
            }
          }
        });
      } finally {
        end(null);
      }
    }
    // 用户关闭与传输失联可能同时发生。等同一次远端释放完成后才解除本地占用。
    async function close() {
      if (!done) cleanup ??= remove();
      await cleanup;
    }
    async function disconnected() {
      try {
        await close();
      } catch (err) {
        log.error({ err, ptyId: data.id }, 'cannot release disconnected terminal');
      }
    }
    async function connect() {
      const url = new URL(response.url);
      url.protocol = 'ws:';
      url.pathname = '/pty/' + encodeURIComponent(data.id) + '/connect';
      url.searchParams.set('directory', directory);
      const ws = connection ? new AuthenticatedSocket(url, { headers: connection.auth }) : new WebSocket(url);
      socket = ws;
      const opened = Promise.withResolvers<void>();
      socket.onmessage = (event: { data: unknown }) => {
        if (typeof event.data === 'string') onData(event.data);
      };
      socket.onerror = socket.onclose = () => opened.reject(new Error('Terminal closed while connecting'));
      socket.onopen = () => {
        ws.onerror = ws.onclose = () => {
          if (!done && !cleanup) void disconnected();
        };
        opened.resolve();
      };
      await opened.promise;
    }
    try {
      await request('pty.connect', connect);
    } catch (error) {
      await close();
      throw error;
    }
    return {
      async currentDirectory() {
        if (done) return undefined;
        const path = await host.processDirectory(data.pid);
        return done ? undefined : path;
      },
      write(text) {
        if (socket?.readyState !== WebSocket.OPEN)
          throw new AppError(ErrorCode.AssistantTerminalClosed, 'Terminal disconnected');
        socket.send(text);
      },
      async update(fields) {
        await request('pty.update', () =>
          sdk.pty.update(
            { ...ref, ...(fields.size ? { size: fields.size } : {}), ...(fields.title ? { title: fields.title } : {}) },
            options,
          ),
        );
      },
      close,
    };
  };
}
