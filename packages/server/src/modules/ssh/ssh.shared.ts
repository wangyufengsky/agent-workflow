import {
  AppError,
  ErrorCode,
  type SshControl,
  type SshShared,
  type SshSharedUpdate,
  type SshSharedWrite,
  SshWriter,
} from '@aw/shared';
import type { SshConnection } from './ssh.client.ts';
import { closed, endSlot, openSlot, type Slot, updateSlot, writeSlot } from './ssh.terminals.ts';

const PAGE = 12_000;
const taken = () =>
  new AppError(
    ErrorCode.SshTerminalTaken,
    'Input ownership changed. Read the shared terminal before continuing. Do not replay the previous input.',
  );

function waitForOutput({ channel }: Slot, ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      channel.off('data', done);
      channel.stderr.off('data', done);
      channel.off('close', done);
      signal.removeEventListener('abort', done);
      resolve();
    }
    channel.once('data', done);
    channel.stderr.once('data', done);
    channel.once('close', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** 游标以回显里的 UTF-16 位置计数，传给 xterm 的仍是原始 PTY 输出。 */
async function read(slot: Slot, cursor: number | undefined, waitMs: number | undefined, signal: AbortSignal) {
  const { output, info } = slot;
  if (cursor !== undefined && cursor > output.length)
    throw new AppError(ErrorCode.ValidationFailed, 'Invalid PTY output cursor');
  if (waitMs && info.running && output.length === (cursor ?? 0)) await waitForOutput(slot, waitMs, signal);
  signal.throwIfAborted();
  const tail = output.tail;
  const first = output.length - tail.length;
  let start = Math.max(0, (cursor ?? output.length - PAGE) - first);
  if (start < tail.length && /[\uDC00-\uDFFF]/u.test(tail[start] ?? '')) start++;
  let end = Math.min(tail.length, start + PAGE);
  if (end < tail.length && /[\uD800-\uDBFF]/u.test(tail[end - 1] ?? '')) end--;
  return {
    output: tail.slice(start, end),
    next: first + end,
    more: end < tail.length,
    truncated: (cursor ?? 0) < first + start,
  };
}

/** 一次选择持有一个交互终端。写入权变化不触碰远端通道和输出缓冲。 */
export function sharedTerminal(serverId: string, changed: () => void) {
  let slot: Slot | undefined;
  let writer: SshWriter = SshWriter.Assistant;
  let revision = 0;
  let opening = false;
  const get = (id: string) => {
    if (!slot || slot.info.id !== id) throw closed();
    return slot;
  };
  const describe = (s: Slot): SshShared => ({
    ...s.info,
    writer,
    revision,
    truncated: s.output.length > s.output.tail.length,
  });
  function dispose() {
    const current = slot;
    slot = undefined;
    if (current) endSlot(current);
  }
  function verify(id: string, expected?: number) {
    const s = get(id);
    if (!s.info.running) throw closed();
    if (writer !== SshWriter.Assistant || (expected !== undefined && expected !== revision)) throw taken();
    return describe(s);
  }
  return {
    info: () => slot && describe(slot),
    verify,
    async open(connection: SshConnection, directory: string, signal: AbortSignal) {
      if (slot?.info.running) return describe(slot);
      if (opening) throw new AppError(ErrorCode.SshTerminalFailed, 'Shared terminal is opening');
      opening = true;
      try {
        const current = await openSlot(connection, serverId, directory, 'Shell', (id) => {
          if (slot?.info.id === id) changed();
        });
        if (signal.aborted) {
          endSlot(current);
          signal.throwIfAborted();
        }
        slot = current;
        writer = SshWriter.Assistant;
        revision = 0;
        changed();
        return describe(current);
      } finally {
        opening = false;
      }
    },
    async read(id: string, cursor: number | undefined, waitMs: number | undefined, signal: AbortSignal) {
      const s = get(id);
      const page = await read(s, cursor, waitMs, signal);
      return { terminal: describe(s), page };
    },
    submit(id: string, expected: number | undefined, data?: string) {
      if (expected === undefined) throw taken();
      verify(id, expected);
      const s = get(id);
      if (data !== undefined) writeSlot(s, data);
      else {
        endSlot(s);
        changed();
      }
      return describe(s);
    },
    control(input: SshControl) {
      const s = get(input.terminalId);
      if (input.revision !== revision) throw taken();
      if (input.action === 'close') dispose();
      else {
        if (!s.info.running) throw closed();
        const next = input.action === 'take' ? SshWriter.User : SshWriter.Assistant;
        if (writer === next) throw taken();
        writer = next;
        revision++;
      }
      changed();
    },
    update(input: SshSharedUpdate) {
      const s = get(input.terminalId);
      updateSlot(s, input);
      if (input.title) changed();
      return describe(s);
    },
    input(input: SshSharedWrite) {
      const s = get(input.terminalId);
      if (writer !== SshWriter.User || input.revision !== revision) throw taken();
      writeSlot(s, input.data);
    },
    output: (id: string) => get(id).output.subscribe(),
    dispose,
  };
}
