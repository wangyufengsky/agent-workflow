import { DevelopmentRole, TranscriptEntryKind as Kind, type TranscriptEntry } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { DiffView } from '../../components/diff/diff-view.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DIRECT_COPY as C } from '../../copy/development.ts';
import s from './development.module.css';
import { useDevelopment } from './direct-development.tsx';
import { Preview, useEdits } from './history-actions.tsx';
import { startWork } from './transfer-request.ts';
import { useTurnChanges } from './workspace-changes.tsx';
import { changesQuery, type DevelopmentConversation } from './workspace-state.ts';

type Props = { conversation: DevelopmentConversation; entries: readonly TranscriptEntry[]; turnStart: number };

export function TurnResult(props: Props) {
  const latest = useEdits(props.conversation.id).data?.turns.at(-1);
  if (!latest?.changed || latest.startSeq !== props.turnStart) return null;
  return <Changes key={latest.turnId} {...props} turnId={latest.turnId} />;
}

function Changes({ conversation: c, entries, turnStart, turnId }: Props & { turnId: number }) {
  const turn = useTurnChanges(c);
  const status = useQuery(changesQuery(c));
  const [undo, setUndo] = useState(false);
  const action = useDevelopment(c, c.projectId, true);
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
    <section className={s.block}>
      <strong>{C.summary(files.length)}</strong>
      {files.map((file) => (
        <details key={file.path}>
          <summary>{file.path}</summary>
          <DiffView mode="unified" file={file} />
        </details>
      ))}
      <div className={s.row}>
        {pending && (
          <Button
            size="sm"
            disabled={action.isPending}
            onClick={() => action.start(DevelopmentRole.Build, C.commitRequest(paths))}
          >
            {C.commit}
          </Button>
        )}
        <Button size="sm" onClick={() => setUndo(true)}>
          {C.undo}
        </Button>
        <Button size="sm" onClick={transfer}>
          {C.transfer}
        </Button>
      </div>
      {undo && <Preview conversation={c} turnId={turnId} redo={false} close={() => setUndo(false)} />}
      {action.dialog}
      {action.error && <ErrorState error={action.error} />}
    </section>
  );
}
