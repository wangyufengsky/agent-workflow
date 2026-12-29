import {
  cancelSshTransferOp,
  SshActivityKind as Kind,
  type SshActivity,
  type SshFileProgress,
  type SshRecord,
  SshState,
  sshActive,
  stopSshActivityOp,
} from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { formatBytes } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import s from './command.module.css';
export function StopSsh({ activity }: { activity: SshActivity }) {
  const stop = useMutation({
    mutationFn: () =>
      activity.conversationId === 'personal'
        ? callOperation(cancelSshTransferOp, { id: activity.serverId, operationId: activity.operationId })
        : callOperation(stopSshActivityOp, {
            conversationId: activity.conversationId,
            serverId: activity.serverId,
            operationId: activity.operationId,
          }),
  });
  return (
    <>
      <Button
        size="sm"
        disabled={activity.state === SshState.Stopping}
        pending={stop.isPending}
        onClick={() => stop.mutate()}
      >
        {C.stop}
      </Button>
      {stop.error && <ErrorState error={stop.error} />}
    </>
  );
}

export function FileSummary({ file, kind }: { file: SshFileProgress; kind: Kind }) {
  const source = file.local ?? C.toChat;
  return (
    <div className={s.summary}>
      <span className="mono">
        {kind === Kind.Upload
          ? source + ' → ' + file.path
          : kind === Kind.Download
            ? file.path + ' → ' + source
            : file.path}
      </span>
      {file.mode && <strong>{C.mode[file.mode]}</strong>}
      {file.current && (
        <span>
          {file.current} · {C.total(file.completed)}
        </span>
      )}
      {file.conflict && <span role="status">{file.completed ? C.changedAfter : C.conflict}</span>}
      {file.incomplete && <span role="status">{C.incomplete}</span>}
      {file.cleanupPath && <span role="status">{C.cleanup(file.cleanupPath)}</span>}
      {file.skipped?.length ? (
        <details>
          <summary>
            {C.skipped} · {file.skipped.length}
          </summary>
          <pre className={s.output}>{file.skipped.join('\n')}</pre>
        </details>
      ) : null}
    </div>
  );
}
export function Transfer({ record: r, compact = false }: { record: SshRecord; compact?: boolean }) {
  const { file } = r;
  if (!file) return null;
  const { bytes, totalBytes: total } = file;
  return (
    <section className={s.transfer} data-testid="ssh-transfer" data-state={r.state}>
      <div className={s.row}>
        <strong>
          {r.manual ? C.user : C.ai} · {C.action[r.kind]}
        </strong>
        <time>{new Date(r.startedAt).toLocaleTimeString()}</time>
        <span className={s.result}>{C.receipt(r)}</span>
        {sshActive(r.state) && <StopSsh activity={r} />}
      </div>
      <FileSummary file={file} kind={r.kind} />
      <progress
        aria-label={C.progress}
        max={total || 1}
        value={total ? bytes : r.state === SshState.Completed ? 1 : undefined}
      />
      <div className={s.row}>
        <span>
          {formatBytes(bytes)}
          {total !== undefined && ' / ' + formatBytes(total)}
        </span>
        {!compact && <span>{C.bytes(bytes)}</span>}
      </div>
      {r.state === SshState.Unknown && <p role="status">{C.unknownTransfer}</p>}
      {r.error && r.state !== SshState.Stopped && <pre className={s.output}>{r.error}</pre>}
    </section>
  );
}
