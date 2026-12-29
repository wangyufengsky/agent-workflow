import { randomUUID } from 'node:crypto';
import {
  ServerEventType,
  SSH_RECENT_CHARS,
  type SshFrame,
  type SshRecord,
  type SshRef,
  SshState,
  sshActive,
  sshActivitySchema,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { outputFeed } from '../../core/terminal-output.ts';
export type ActivityDeps = { clock: Clock; unit: UnitOfWork };

const encode = (frame: SshFrame) => JSON.stringify(frame) + '\n';
const snapshot = (record: SshRecord) => encode({ type: 'record', record });

/** 每个已选目标一份近期现场。全局只发定位信息与状态，命令和输出走按需订阅。 */
export function selection(ref: SshRef, { clock, unit }: ActivityDeps) {
  const feed = outputFeed();
  const recent: SshRecord[] = [];
  const active = new Map<string, AbortController>();
  function publish(record: SshRecord) {
    feed.write(snapshot(record));
    unit.publish({ type: ServerEventType.SshActivity, data: sshActivitySchema.parse(record) });
  }
  function start(input: Pick<SshRecord, 'kind' | 'command' | 'directory'>, parent?: AbortSignal) {
    parent?.throwIfAborted();
    const controller = new AbortController();
    const operationId = randomUUID();
    const record: SshRecord = {
      ...ref,
      ...input,
      operationId,
      startedAt: clock.now(),
      state: SshState.Running,
      finishedAt: null,
      exitCode: null,
      exitSignal: null,
      output: '',
      truncated: false,
    };
    const stop = () => controller.abort();
    active.set(operationId, controller);
    parent?.addEventListener('abort', stop, { once: true });
    controller.signal.addEventListener(
      'abort',
      () => {
        record.state = SshState.Stopping;
        publish(record);
      },
      { once: true },
    );
    recent.push(record);
    if (recent.length > 16) {
      const first = recent.findIndex((r) => !sshActive(r.state));
      if (first !== -1) recent.splice(first, 1);
    }
    publish(record);
    return {
      signal: controller.signal,
      output(text: string) {
        if (!text || !active.has(operationId)) return;
        const output = record.output + text;
        if (output.length > SSH_RECENT_CHARS) record.truncated = true;
        record.output = output.slice(-SSH_RECENT_CHARS);
        feed.write(encode({ type: 'output', operationId, text }));
      },
      finish(state: SshState, exitCode: number | null = null, exitSignal: string | null = null) {
        parent?.removeEventListener('abort', stop);
        active.delete(operationId);
        Object.assign(record, { state, exitCode, exitSignal, finishedAt: clock.now() });
        publish(record);
        return sshActivitySchema.parse(record);
      },
    };
  }
  return {
    id: randomUUID(),
    start,
    list: () => recent.map((record) => sshActivitySchema.parse(record)),
    output: () => feed.subscribe(recent.map(snapshot).join('')),
    stop: (operationId: string) => active.get(operationId)?.abort(),
    remove() {
      for (const controller of active.values()) controller.abort();
      feed.end();
    },
  };
}
export type Selection = ReturnType<typeof selection>;
