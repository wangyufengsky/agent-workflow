import { PermissionDecision, type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { CONFIRMATION_COPY as C } from '../../copy/assistant.ts';
import { ATTEMPT_COPY } from '../../copy/attempts.ts';
import styles from './assistant.module.css';
import cards from './cards.module.css';
import { QuoteButton } from './conversation-references.tsx';

type Request = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.Permission }>['data'];
type Reply = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.PermissionReply }>['data'];
type ToolCallEntry = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;

export type MergedPermission = {
  seq: number;
  request: Request;
  decision: Reply;
};

function toolMatchesPermission(call: ToolCallEntry, request: Request): boolean {
  if (request.permission === 'edit') {
    return call.data.tool === 'edit' || call.data.tool === 'write' || call.data.tool === 'patch';
  }
  return call.data.tool === request.permission;
}

function findOwningToolSeq(
  entries: readonly TranscriptEntry[],
  permissionIndex: number,
  request: Request,
  decision: Reply,
): number | undefined {
  const candidates: ToolCallEntry[] = [];
  for (let i = permissionIndex - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry === undefined) continue;
    if (
      entry.kind === TranscriptEntryKind.UserMessage ||
      entry.kind === TranscriptEntryKind.Text ||
      entry.kind === TranscriptEntryKind.Reasoning
    ) {
      break;
    }
    if (entry.kind === TranscriptEntryKind.ToolCall && toolMatchesPermission(entry, request)) {
      candidates.push(entry);
    }
  }
  if (candidates.length === 0) return undefined;
  if (request.permission === 'bash') {
    if (decision.command !== undefined) {
      return candidates.find((call) => call.data.input.command === decision.command)?.seq;
    }
    const patternMatch = candidates.find((call) => {
      const cmd = call.data.input.command;
      return typeof cmd === 'string' && request.patterns.some((p) => p !== '' && cmd.includes(p));
    });
    return patternMatch?.seq ?? candidates[0]?.seq;
  }
  return candidates[0]?.seq;
}

/** 按历史顺序在同一对话内配对。重复使用的原生 ID 不可把旧答复或当前按钮套到另一条请求。 */
export function permissionHistory(entries: readonly TranscriptEntry[]) {
  const calls = new Map<string, ToolCallEntry['data']>();
  const pending = new Map<string, number>();
  const replies = new Map<number, Reply>();
  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.ToolCall) calls.set(entry.data.callId, entry.data);
    if (entry.kind === TranscriptEntryKind.Permission) pending.set(entry.data.permissionId, entry.seq);
    if (entry.kind !== TranscriptEntryKind.PermissionReply) continue;
    const seq = pending.get(entry.data.permissionId);
    if (seq === undefined) continue;
    replies.set(seq, entry.data);
    pending.delete(entry.data.permissionId);
  }
  const mergedByToolSeq = new Map<number, MergedPermission[]>();
  const foldedPermissionSeqs = new Set<number>();
  entries.forEach((entry, index) => {
    if (entry.kind !== TranscriptEntryKind.Permission) return;
    const decision = replies.get(entry.seq);
    if (decision === undefined || !decision.automatic || decision.reply === PermissionDecision.Reject) return;
    const toolSeq = findOwningToolSeq(entries, index, entry.data, decision);
    if (toolSeq === undefined) return;
    const list = mergedByToolSeq.get(toolSeq);
    const record: MergedPermission = { seq: entry.seq, request: entry.data, decision };
    if (list !== undefined) list.push(record);
    else mergedByToolSeq.set(toolSeq, [record]);
    foldedPermissionSeqs.add(entry.seq);
  });
  return { calls, pending, replies, mergedByToolSeq, foldedPermissionSeqs };
}

export function PermissionRecord({ request, decision }: { request: Request; decision: Reply | undefined }) {
  const outcome = decision ? C.permissionDecision[decision.reply] : C.permissionUnknown;
  const label = `${C.permissionRecord} · ${decision?.automatic ? C.automaticDecision(outcome) : outcome}`;
  return (
    <details className={styles.execution}>
      <summary>
        {label}
        <QuoteButton citation={{ kind: 'card', text: `${label} · ${request.permission}` }} />
      </summary>
      <pre className={cards.json}>{ATTEMPT_COPY.permission(request.permission, request.patterns.join(' '))}</pre>
      {decision?.command && !request.patterns.includes(decision.command) && (
        <pre className={cards.json}>{decision.command}</pre>
      )}
      {decision?.directory && <p className="hint">{decision.directory}</p>}
    </details>
  );
}
