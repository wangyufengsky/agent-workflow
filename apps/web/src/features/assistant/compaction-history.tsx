import { type ContextCompactionDTO, getAssistantContextOp, listCompactionsOp, type TranscriptEntry } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { CONTEXT_COPY as C } from '../../copy/context.ts';
import styles from './assistant.module.css';

const partOf = (entry: TranscriptEntry) =>
  'partId' in entry ? entry.partId : 'callId' in entry.data ? entry.data.callId : undefined;

export function useCompactions(id: string, entries: readonly TranscriptEntry[]) {
  const query = useQuery({
    queryKey: ['context', 'assistant', id, 'compactions'],
    queryFn: () => callOperation(listCompactionsOp, { id }),
  });
  const items = query.data?.items;
  // 旧版消息沿用上下文抽屉返回的原文坐标，不按相同的正文猜位置。
  const context = useQuery({
    queryKey: ['context', 'assistant', id],
    queryFn: () => callOperation(getAssistantContextOp, { id }),
    enabled: !!items?.length && entries.some((e) => !e.messageId && partOf(e)),
  });
  const markers = useMemo(() => {
    const result = new Map<number, ContextCompactionDTO>();
    if (!items?.length) return result;
    const parts = new Map<string, string>();
    for (const message of context.data?.messages ?? [])
      for (const part of message.boundaryParts ?? []) parts.set(part, message.id);
    const last = new Map<string, number>();
    for (const entry of entries) {
      const messageId = entry.messageId ?? parts.get(partOf(entry) ?? '');
      if (messageId) last.set(messageId, entry.seq);
    }
    for (const item of items) {
      const seq = last.get(item.boundaryMessageId);
      if (seq !== undefined) result.set(seq, item);
    }
    return result;
  }, [items, entries, context.data]);
  return { items, markers, query };
}

export function CompactionMarker({ current, items }: { current: ContextCompactionDTO; items: ContextCompactionDTO[] }) {
  const [open, setOpen] = useState(false);
  const index = items.indexOf(current);
  return (
    <details className={styles.handoff} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{C.marker(items.length)}</summary>
      {open && (
        <>
          <strong>{C.version(index + 1, current.trigger, current.model)}</strong>
          <p>{current.summaryText}</p>
          {items
            .slice(0, index)
            .reverse()
            .map((item, n) => (
              <details key={item.id}>
                <summary>{C.version(index - n, item.trigger, item.model)}</summary>
                <p>{item.summaryText}</p>
              </details>
            ))}
        </>
      )}
    </details>
  );
}
