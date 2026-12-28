import { DevelopmentRole, type FileDiffDTO, TranscriptEntryKind as Kind, type TranscriptEntry } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { DiffView } from '../../components/diff/diff-view.tsx';
import { parseUnifiedDiff } from '../../components/diff/parse-diff.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { PathText } from '../../components/path-text.tsx';
import { DIRECT_COPY as C } from '../../copy/development.ts';
import { QuoteButton } from './conversation-references.tsx';
import s from './development.module.css';
import { CommitDialog } from './direct-development.tsx';
import { Preview, useEdits } from './history-actions.tsx';
import { startWork } from './transfer-request.ts';
import { useTurnChanges } from './workspace-changes.tsx';
import { changesQuery, type DevelopmentConversation } from './workspace-state.ts';

type Props = { conversation: DevelopmentConversation; entries: readonly TranscriptEntry[]; turnStart: number };
type LineDelta = { added: number; removed: number };

function fileDelta(file: FileDiffDTO): LineDelta | null {
  if (!('diff' in file)) return null;
  const parsed = parseUnifiedDiff(file.diff);
  if (parsed.binary) return null;
  let added = 0;
  let removed = 0;
  for (const hunk of parsed.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'del') removed += 1;
    }
  }
  return { added, removed };
}

function DeltaBadge({ added, removed }: LineDelta) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className={s.turnDelta}>
      {added > 0 && <span className={s.deltaAdd}>+{added}</span>}
      {removed > 0 && <span className={s.deltaDel}>−{removed}</span>}
    </span>
  );
}

export function TurnResult(props: Props) {
  const latest = useEdits(props.conversation.id).data?.turns.at(-1);
  if (!latest?.changed || latest.startSeq !== props.turnStart) return null;
  return <Changes key={latest.turnId} {...props} turnId={latest.turnId} />;
}

function Changes({ conversation: c, entries, turnStart, turnId }: Props & { turnId: number }) {
  const turn = useTurnChanges(c);
  const status = useQuery(changesQuery(c));
  const [undo, setUndo] = useState(false);
  const [commit, setCommit] = useState(false);
  const rawFiles = turn.data?.files;
  const stats = useMemo(() => {
    const byPath = new Map<string, LineDelta | null>();
    let added = 0;
    let removed = 0;
    let hasDelta = false;
    for (const file of rawFiles ?? []) {
      const delta = fileDelta(file);
      byPath.set(file.path, delta);
      if (delta !== null) {
        added += delta.added;
        removed += delta.removed;
        hasDelta = true;
      }
    }
    return { byPath, added, removed, hasDelta };
  }, [rawFiles]);
  if (turn.isError) return <ErrorState error={turn.error} onRetry={() => void turn.refetch()} />;
  if (turn.data?.turnId !== turnId || !turn.data.files.length) return null;
  const files = turn.data.files;
  const paths = files.map((f) => f.path);
  const pending = status.data?.files.some((file) => paths.includes(file.path));
  function transfer() {
    const text = entries
      .flatMap((e) =>
        e.seq >= turnStart && (e.kind === Kind.UserMessage || e.kind === Kind.Text) ? [e.data.text] : [],
      )
      .join('\n\n');
    startWork({ kind: 'task', id: c.id, projectId: c.projectId, text, seq: turnStart });
  }
  return (
    <section className={s.turnCard}>
      <header className={s.turnHead}>
        <span className={s.turnHeadIcon} aria-hidden="true">
          <Icon name="layers" size="sm" />
        </span>
        <strong className={s.turnTitle}>{C.summary(files.length)}</strong>
        {stats.hasDelta && <DeltaBadge added={stats.added} removed={stats.removed} />}
        <QuoteButton citation={{ kind: 'card', text: [C.summary(files.length), ...paths].join('\n') }} />
      </header>
      <div className={s.turnFiles}>
        {files.map((file) => {
          const delta = stats.byPath.get(file.path) ?? null;
          return (
            <details key={file.path} className={s.turnFile}>
              <summary className={s.turnFileHead}>
                <span className={s.turnFileChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
                <span className={s.turnFilePath}>
                  <PathText path={file.path} />
                </span>
                {delta !== null && <DeltaBadge added={delta.added} removed={delta.removed} />}
              </summary>
              <div className={s.turnDiff}>
                <DiffView mode="unified" file={file} />
              </div>
            </details>
          );
        })}
      </div>
      <footer className={s.turnFoot}>
        {pending && c.agent?.role === DevelopmentRole.Build && (
          <Button size="sm" variant="secondary" onClick={() => setCommit(true)}>
            {C.commit}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => setUndo(true)}>
          {C.undo}
        </Button>
        <Button size="sm" variant="ghost" onClick={transfer}>
          {C.transfer}
        </Button>
      </footer>
      {undo && <Preview conversation={c} turnId={turnId} redo={false} close={() => setUndo(false)} />}
      {commit && <CommitDialog conversation={c} paths={paths} close={() => setCommit(false)} />}
    </section>
  );
}
