import {
  mergePiece,
  SESSION_MAX_EXCERPTS,
  SESSION_SOURCE_CHARS,
  TranscriptEntryKind as T,
  type TextPiece,
  type TranscriptEntry,
} from '@aw/shared';
import { useMemo } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { useAssistantHistory } from './assistant.queries.ts';
import s from './continuity.module.css';

// 与服务端使用同一个首分片序号。分页边缘的不完整输出不能作为授权材料。
function visible(entries: TranscriptEntry[]) {
  const pieces = new Map<number, TextPiece>(),
    parts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === T.UserMessage) pieces.set(entry.seq, { text: entry.data.text, offset: 0 });
    if (entry.kind !== T.Text) continue;
    const seq = parts.get(entry.partId) ?? entry.seq;
    parts.set(entry.partId, seq);
    const prev = pieces.get(seq);
    pieces.set(seq, prev ? mergePiece(prev, entry.data) : entry.data);
  }
  return [...pieces]
    .filter(([, p]) => p.offset === 0 && !!p.text.trim() && p.text.length <= SESSION_SOURCE_CHARS)
    .reverse();
}
export function ExchangeExcerpts({
  id,
  selection,
  onChange,
}: {
  id: string;
  selection: number[];
  onChange: (v: number[]) => void;
}) {
  const { entries, pages } = useAssistantHistory(id);
  const items = useMemo(() => visible(entries), [entries]);
  return (
    <div className={s.stack}>
      {pages.isError && <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />}
      <div className={s.picker}>
        {pages.data && !items.length && <p className="hint">{C.noMessages}</p>}
        {items.map(([seq, p]) => (
          <div key={seq} className={s.pick}>
            <label className={s.check}>
              <input
                type="checkbox"
                checked={selection.includes(seq)}
                disabled={selection.length >= SESSION_MAX_EXCERPTS && !selection.includes(seq)}
                onChange={(e) => onChange(e.target.checked ? [...selection, seq] : selection.filter((v) => v !== seq))}
              />
              <span>
                {C.messageSeq(seq)} · {p.text}
              </span>
            </label>
          </div>
        ))}
      </div>
      {pages.hasNextPage && (
        <Button size="sm" pending={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          {C.load}
        </Button>
      )}
    </div>
  );
}
