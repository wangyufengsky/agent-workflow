import { type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { CONFIRMATION_COPY as C } from '../../copy/assistant.ts';
import { ATTEMPT_COPY } from '../../copy/attempts.ts';
import styles from './assistant.module.css';
import cards from './cards.module.css';

type Request = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.Permission }>['data'];
type Reply = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.PermissionReply }>['data'];

/** 按历史顺序在同一对话内配对。重复使用的原生 ID 不可把旧答复或当前按钮套到另一条请求。 */
export function permissionHistory(entries: readonly TranscriptEntry[]) {
  const pending = new Map<string, number>();
  const replies = new Map<number, Reply>();
  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.Permission) pending.set(entry.data.permissionId, entry.seq);
    if (entry.kind !== TranscriptEntryKind.PermissionReply) continue;
    const seq = pending.get(entry.data.permissionId);
    if (seq === undefined) continue;
    replies.set(seq, entry.data);
    pending.delete(entry.data.permissionId);
  }
  return { pending, replies };
}

export function PermissionRecord({ request, decision }: { request: Request; decision: Reply | undefined }) {
  const outcome = decision ? C.permissionDecision[decision.reply] : C.permissionUnknown;
  return (
    <details className={styles.execution}>
      <summary>
        {C.permissionRecord} · {decision?.automatic ? C.automaticDecision(outcome) : outcome}
      </summary>
      <pre className={cards.json}>{ATTEMPT_COPY.permission(request.permission, request.patterns.join(' '))}</pre>
      {decision?.command && !request.patterns.includes(decision.command) && (
        <pre className={cards.json}>{decision.command}</pre>
      )}
      {decision?.directory && <p className="hint">{decision.directory}</p>}
    </details>
  );
}
