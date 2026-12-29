import { randomUUID } from 'node:crypto';
import { AppError, ErrorCode, type SshTerminalDTO, type TerminalRef, type TerminalUpdate } from '@aw/shared';
import type { ClientChannel } from 'ssh2';
import { terminalOutput } from '../../core/terminal-output.ts';
import { disconnected, openPty, type SshConnection } from './ssh.client.ts';

type Slot = { info: SshTerminalDTO; channel: ClientChannel; output: ReturnType<typeof terminalOutput> };

export function createSshTerminals(
  connection: (id: string) => SshConnection,
  directory: (id: string) => string,
  changed: (id: string) => void,
) {
  const slots = new Map<string, Slot>();
  const list = (id: string) => Array.from(slots.values(), (s) => s.info).filter((t) => t.serverId === id);
  const closed = () => new AppError(ErrorCode.AssistantTerminalClosed, 'SSH terminal closed');
  const lookup = ({ id, terminalId }: TerminalRef) => {
    const slot = slots.get(terminalId);
    if (!slot || slot.info.serverId !== id) throw closed();
    return slot;
  };
  function close(ref: TerminalRef) {
    const { channel, output } = lookup(ref);
    slots.delete(ref.terminalId);
    output.end();
    channel.close();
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
      const channel = await openPty(current.client, cwd);
      if (!current.active) {
        channel.close();
        throw disconnected();
      }
      const names = new Set(list(id).map((t) => t.title));
      let n = 1;
      while (names.has(`Shell ${n}`)) n++;
      const info: SshTerminalDTO = {
        id: randomUUID(),
        serverId: id,
        title: `Shell ${n}`,
        cwd,
        running: true,
        exitCode: null,
      };
      const output = terminalOutput();
      slots.set(info.id, { channel, output, info });
      channel.setEncoding('utf8').on('data', output.write);
      channel.stderr.setEncoding('utf8').on('data', output.write);
      channel.on('exit', (code) => {
        info.exitCode = typeof code === 'number' ? code : null;
      });
      channel.on('error', () => channel.close());
      channel.once('close', () => {
        info.running = false;
        output.end();
        if (slots.has(info.id)) changed(id);
      });
      changed(id);
      return info;
    },
    update(input: TerminalUpdate) {
      const { channel, info } = lookup(input);
      if (input.size && info.running) channel.setWindow(input.size.rows, input.size.cols, 0, 0);
      if (input.title) {
        info.title = input.title;
        changed(input.id);
      }
      return info;
    },
    write(input: TerminalRef & { data: string }) {
      const { info, channel } = lookup(input);
      if (!info.running || !channel.writable) throw closed();
      channel.write(input.data);
    },
    output: (ref: TerminalRef) => lookup(ref).output.subscribe(),
  };
}
