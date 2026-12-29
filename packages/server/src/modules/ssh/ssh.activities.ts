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
  sshTransfer,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { outputFeed } from '../../core/terminal-output.ts';
import { sharedTerminal } from './ssh.shared.ts';
export type ActivityDeps = { clock: Clock; unit: UnitOfWork };

const encode = (frame: SshFrame) => JSON.stringify(frame) + '\n';
const snapshot = (record: SshRecord) => encode({ type: 'record', record });

/** 每个已选目标一份近期现场。全局只发定位信息与状态，命令和输出走按需订阅。 */
export function selection(ref: SshRef, { clock, unit }: ActivityDeps, personal = false) {
  const feed = outputFeed();
  const changed = () => unit.publish({ type: ServerEventType.SshUpdated, data: { serverId: ref.serverId } });
  const shared = sharedTerminal(ref.serverId, changed);
  const recent: SshRecord[] = [];
  const active = new Map<string, AbortController>();
  function publish(record: SshRecord) {
    feed.write(snapshot(record));
    if (!personal && !record.manual)
      unit.publish({ type: ServerEventType.SshActivity, data: sshActivitySchema.parse(record) });
    if (sshTransfer(record.kind)) changed();
  }
  function start(input: Pick<SshRecord, 'kind' | 'command' | 'directory' | 'file' | 'manual'>, parent?: AbortSignal) {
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
    let last = 0;
    return {
      record,
      // 按写入回执更新字节数。首帧与最终帧总是即时发送。
      progress(force = false) {
        const now = clock.now();
        if (force || now - last >= 80) {
          last = now;
          feed.write(snapshot(record));
        }
      },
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
    shared,
    start,
    readPage(version: string, path: string, oldText: string) {
      return recent.findLast(
        (r) =>
          !r.manual &&
          r.page?.kind === 'text' &&
          r.page.version === version &&
          (r.page.path === path || r.file?.path === path) &&
          (oldText ? r.page.text.includes(oldText) : !r.page.size),
      )?.page;
    },
    list: () => recent.map((record) => sshActivitySchema.parse(record)),
    output: () => feed.subscribe(recent.map(snapshot).join('')),
    stop: (operationId: string) => active.get(operationId)?.abort(),
    remove() {
      for (const controller of active.values()) controller.abort();
      shared.dispose();
      feed.end();
    },
  };
}
export type Selection = ReturnType<typeof selection>;
export type SshAction = ReturnType<Selection['start']>;
