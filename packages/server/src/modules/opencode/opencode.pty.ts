import { AppError, ErrorCode, type TerminalUpdate } from '@aw/shared';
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
    async function remove() {
      try {
        await host.stopTerminalChildren(data.pid);
      } catch (err) {
        log.warn({ err, ptyId: data.id }, 'Cannot signal PTY children before removing terminal');
      }
      if (!done) await request('pty.remove', () => sdk.pty.remove(ref, options));
    }
    const url = new URL(response.url);
    url.protocol = 'ws:';
    url.pathname = '/pty/' + encodeURIComponent(data.id) + '/connect';
    url.searchParams.set('directory', directory);
    const socket = new WebSocket(url);
    const opened = Promise.withResolvers<void>();
    let done = false;
    function end(exitCode: number | null) {
      if (done) return;
      done = true;
      offEvent();
      offLost();
      socket.close();
      onExit(exitCode);
    }
    const offEvent = runtime.onEvent((raw) => {
      const parsed = exited.safeParse(raw);
      if (parsed.success && parsed.data.payload.properties.id === data.id) end(parsed.data.payload.properties.exitCode);
    });
    const offLost = runtime.onLost(() => end(null));
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') onData(event.data);
    };
    socket.onopen = () => opened.resolve();
    socket.onclose = () => {
      opened.reject(new Error('Terminal closed while connecting'));
      // 传输中断后无法继续操作，需释放对应进程。
      if (!done)
        void remove()
          .catch((err) => {
            if (!done) log.warn({ err, ptyId: data.id }, 'Cannot release disconnected terminal');
          })
          .finally(() => end(null));
    };
    try {
      await request('pty.connect', () => opened.promise);
    } catch (error) {
      end(null);
      throw error;
    }
    return {
      async currentDirectory() {
        if (done) return undefined;
        const path = await host.processDirectory(data.pid);
        return done ? undefined : path;
      },
      write(text) {
        if (socket.readyState !== WebSocket.OPEN)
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
      async close() {
        if (!done) await remove();
        end(null);
      },
    };
  };
}
