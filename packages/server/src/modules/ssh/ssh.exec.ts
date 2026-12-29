import { SshActivityKind, type SshExecResult, SshState } from '@aw/shared';
import type { Client, ClientChannel } from 'ssh2';
import type { Selection } from './ssh.activities.ts';
import { inDirectory } from './ssh.client.ts';

const RESULT_CHARS = 12_000;
const STOP_GRACE_MS = 3000;

/** 不分配 PTY，不把 stderr 和 stdout 混成模型结果。界面仍按实际到达顺序持续显示。 */
export function runCommand(
  selected: Selection,
  client: Client,
  command: string,
  directory: string,
  signal?: AbortSignal,
) {
  const action = selected.start({ kind: SshActivityKind.Exec, directory, command }, signal);
  return new Promise<Omit<SshExecResult, 'server'>>((resolve) => {
    let channel: ClientChannel | undefined;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let stdout = '',
      stderr = '',
      truncated = false,
      done = false;
    let timer: NodeJS.Timeout | undefined;
    const append = (value: string, chunk: string) => {
      action.output(chunk);
      if (value.length + chunk.length > RESULT_CHARS) truncated = true;
      return (value + chunk).slice(-RESULT_CHARS);
    };
    function finish(state: SshState) {
      if (done) return;
      done = true;
      action.signal.removeEventListener('abort', stop);
      clearTimeout(timer);
      const receipt = action.finish(state, exitCode, exitSignal);
      resolve({
        ...receipt,
        stdout,
        stderr,
        truncated,
        ...(state === SshState.Unknown
          ? { note: 'No exit receipt. Inspect remote state before deciding what to do. Do not replay the command.' }
          : truncated
            ? { note: 'Only the tail of each stream is shown. Read specific lines from the remote log for more.' }
            : {}),
      });
    }
    function closed() {
      if (exitCode === null && !exitSignal) return finish(SshState.Unknown);
      if (action.signal.aborted && exitSignal) return finish(SshState.Stopped);
      finish(exitCode === 0 ? SshState.Completed : SshState.Failed);
    }
    function interrupt() {
      try {
        channel?.signal('TERM');
      } catch {
        channel?.close();
      }
    }
    function stop() {
      timer = setTimeout(() => {
        closed();
        channel?.close();
      }, STOP_GRACE_MS);
      interrupt();
    }
    action.signal.addEventListener('abort', stop, { once: true });
    try {
      client.exec(inDirectory(directory, command), (err, stream) => {
        if (err) {
          stderr = append(stderr, err.message);
          finish(SshState.Unknown);
          return;
        }
        stream.on('error', () => closed());
        if (done) {
          stream.close();
          return;
        }
        channel = stream;
        stream.on('exit', (code: number | null, value?: string) => {
          exitCode = code;
          exitSignal = value ?? null;
        });
        stream.on('close', closed);
        stream.setEncoding('utf8').on('data', (chunk: string) => {
          stdout = append(stdout, chunk);
        });
        stream.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr = append(stderr, chunk);
        });
        if (action.signal.aborted) interrupt();
        stream.end();
      });
    } catch {
      stderr = append(stderr, 'SSH command could not be submitted');
      finish(SshState.Failed);
    }
  });
}
