import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
  AppError,
  type AssistantTerminalDTO,
  type AssistantWorkspaceDTO,
  ErrorCode,
  type TerminalRef,
  type TerminalUpdate,
} from '@aw/shared';
import type { OpencodeClient } from '../opencode/index.ts';

type Slot = {
  info: AssistantTerminalDTO;
  port: ReturnType<OpencodeClient['createTerminal']>;
  tail: string;
  readers: Set<PassThrough>;
};
// 切换面板时只在内存中保留最近输出，按键与输出都不写入会话日志。
const SCROLLBACK = 128 * 1024;
const closed = () => new AppError(ErrorCode.AssistantTerminalClosed, 'Terminal closed');

export function createTerminals(
  opencode: OpencodeClient,
  workspaceOf: (id: string) => Pick<AssistantWorkspaceDTO, 'id'>,
  runDirectory: (id: string) => string,
) {
  const slots = new Map<string, Slot>();
  const owners = (workspaceId: string) =>
    Array.from(slots.values())
      .filter(({ info }) => info.workspaceId === workspaceId && info.running)
      .map(({ info }) => info.conversationId);
  const list = (id: string) =>
    Array.from(slots.values(), (slot) => slot.info).filter((info) => info.conversationId === id);
  function lookup({ id, terminalId }: TerminalRef) {
    const slot = slots.get(terminalId);
    if (!slot || slot.info.conversationId !== id) throw closed();
    return slot;
  }
  async function close(ref: TerminalRef) {
    const slot = lookup(ref);
    const port = await slot.port;
    await port.close();
    slots.delete(slot.info.id);
  }
  async function closeConversation(id: string) {
    await Promise.all(list(id).map((info) => close({ id, terminalId: info.id })));
  }
  return {
    list,
    async inspect(id: string, activeId?: string) {
      const items = list(id);
      const active = items.find((item) => item.id === activeId) ?? items.at(-1);
      if (!active?.running) return items;
      const port = await lookup({ id, terminalId: active.id }).port;
      const currentDirectory = await port.currentDirectory();
      // 仅查询可见终端。报告的路径只用于显示，不能更改项目与命令的工作目录。
      return items.map((item) => (item === active && currentDirectory ? { ...item, currentDirectory } : item));
    },
    owners,
    count: (workspaceId: string) => owners(workspaceId).length,
    close,
    closeConversation,
    async dispose() {
      await Promise.all(
        Array.from(new Set(Array.from(slots.values(), (s) => s.info.conversationId)), closeConversation),
      );
    },
    async create(id: string) {
      const { id: workspaceId } = workspaceOf(id);
      const directory = runDirectory(id);
      const names = new Set(list(id).map((t) => t.title));
      let n = 1;
      while (names.has('Shell ' + n)) n++;
      const info: AssistantTerminalDTO = {
        id: randomUUID(),
        workspaceId,
        conversationId: id,
        title: 'Shell ' + n,
        cwd: directory,
        running: true,
        exitCode: null,
      };
      const readers = new Set<PassThrough>();
      const slot: Slot = {
        info,
        readers,
        tail: '',
        port: opencode.createTerminal({
          directory,
          onData(chunk) {
            slot.tail = (slot.tail + chunk).slice(-SCROLLBACK);
            for (const reader of readers)
              if (!reader.write(chunk) && reader.writableLength > SCROLLBACK) reader.destroy();
          },
          onExit(code) {
            info.exitCode = code;
            info.running = false;
            for (const reader of readers) reader.end();
            readers.clear();
          },
        }),
      };
      // 在等候 PTY 连接前登记工作区占用。
      slots.set(info.id, slot);
      try {
        await slot.port;
        return info;
      } catch (error) {
        slots.delete(info.id);
        throw error;
      }
    },
    output(ref: TerminalRef) {
      const slot = lookup(ref);
      const reader = new PassThrough();
      if (slot.tail) reader.write(slot.tail);
      if (slot.info.running) {
        slot.readers.add(reader);
        reader.once('close', () => slot.readers.delete(reader));
      } else reader.end();
      return reader;
    },
    async update(input: TerminalUpdate) {
      const slot = lookup(input);
      if (slot.info.running) await (await slot.port).update(input);
      if (input.title) slot.info.title = input.title;
      return slot.info;
    },
    async write(input: TerminalRef & { data: string }) {
      const slot = lookup(input);
      if (!slot.info.running) throw closed();
      (await slot.port).write(input.data);
    },
  };
}
