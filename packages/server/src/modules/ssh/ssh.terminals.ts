import { randomUUID } from 'node:crypto';
import { AppError, ErrorCode, type SshTerminalDTO, type TerminalRef, type TerminalUpdate } from '@aw/shared';
import type { ClientChannel } from 'ssh2';
import { TERMINAL_SCROLLBACK, terminalOutput } from '../../core/terminal-output.ts';
import { disconnected, openPty, type SshConnection } from './ssh.client.ts';

export type Slot = { info: SshTerminalDTO; channel: ClientChannel; output: ReturnType<typeof terminalOutput> };

export const closed = () => new AppError(ErrorCode.AssistantTerminalClosed, 'SSH terminal closed');

export async function openSlot(
  current: SshConnection,
  serverId: string,
  cwd: string,
  title: string,
  changed: (terminalId: string) => void,
): Promise<Slot> {
  const channel = await openPty(current.client, cwd);
  if (!current.active) {
    channel.close();
    throw disconnected();
  }
  const info: SshTerminalDTO = {
    id: randomUUID(),
    serverId,
    title,
    cwd,
    running: true,
    exitCode: null,
  };
  const output = terminalOutput();
  let truncated = false;
  const append = (chunk: string) => {
    output.write(chunk);
    if (!truncated && output.length > TERMINAL_SCROLLBACK) {
      truncated = true;
      changed(info.id);
    }
  };
  channel.setEncoding('utf8').on('data', append);
  channel.stderr.setEncoding('utf8').on('data', append);
  channel.on('exit', (code) => {
    info.exitCode = typeof code === 'number' ? code : null;
  });
  channel.on('error', () => channel.close());
  channel.once('close', () => {
    info.running = false;
    output.end();
    changed(info.id);
  });
  return { info, channel, output };
}
export function endSlot({ channel, output, info }: Slot) {
  info.running = false;
  output.end();
  channel.close();
}
export function writeSlot({ info, channel }: Slot, data: string) {
  if (!info.running || !channel.writable) throw closed();
  channel.write(data);
}
export function updateSlot({ channel, info }: Slot, input: Pick<TerminalUpdate, 'size' | 'title'>) {
  if (input.size && info.running) channel.setWindow(input.size.rows, input.size.cols, 0, 0);
  if (input.title) info.title = input.title;
  return info;
}

export function createSshTerminals(
  connection: (id: string) => SshConnection,
  directory: (id: string) => string,
  changed: (id: string) => void,
) {
  const slots = new Map<string, Slot>();
  const list = (id: string) => Array.from(slots.values(), (s) => s.info).filter((t) => t.serverId === id);
  const lookup = ({ id, terminalId }: TerminalRef) => {
    const slot = slots.get(terminalId);
    if (!slot || slot.info.serverId !== id) throw closed();
    return slot;
  };
  function close(ref: TerminalRef) {
    const slot = lookup(ref);
    slots.delete(ref.terminalId);
    endSlot(slot);
    changed(ref.id);
  }
  return {
    list,
    close,
    disconnect(id: string) {
      for (const term of list(id)) close({ id, terminalId: term.id });
    },
    async open(id: string) {
      const current = connection(id);
      const cwd = directory(id);
      const names = new Set(list(id).map((t) => t.title));
      let n = 1;
      while (names.has(`Shell ${n}`)) n++;
      const slot = await openSlot(current, id, cwd, `Shell ${n}`, (key) => {
        if (slots.has(key)) changed(id);
      });
      const { info } = slot;
      slots.set(info.id, slot);
      changed(id);
      return info;
    },
    update(input: TerminalUpdate) {
      const info = updateSlot(lookup(input), input);
      if (input.title) changed(input.id);
      return info;
    },
    write(input: TerminalRef & { data: string }) {
      writeSlot(lookup(input), input.data);
    },
    output: (ref: TerminalRef) => lookup(ref).output.subscribe(),
  };
}
