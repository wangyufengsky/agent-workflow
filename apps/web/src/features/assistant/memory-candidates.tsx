import {
  ASSISTANT_MEMORY_MAX_CHARS,
  acceptMemoryCandidateOp,
  dismissMemoryCandidateOp,
  listMemoryCandidatesOp,
  type MemoryCandidateDTO,
  MemoryCandidateSourceKind,
  MemoryCandidateStatus,
  StatusTone,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { MEMORY_COPY as C } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import styles from './memory-candidates.module.css';

function CandidateRow({
  item,
  projectName,
  showSourceLink,
}: {
  item: MemoryCandidateDTO;
  projectName: string | undefined;
  showSourceLink: boolean;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(item.content);
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.memoryCandidatesAll }),
      client.invalidateQueries({ queryKey: queryKeys.assistantMemories }),
    ]);
  };
  const accept = useMutation({
    mutationFn: () => callOperation(acceptMemoryCandidateOp, { id: item.id, content: draft.trim() }),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: () => callOperation(dismissMemoryCandidateOp, { id: item.id }),
    onSuccess: refresh,
  });
  const busy = accept.isPending || dismiss.isPending;

  return (
    <li className={styles.card}>
      <div className={styles.meta}>
        <div className={styles.badges}>
          <StatusBadge tone={StatusTone.Idle} label={C.candidatesSourceKind[item.sourceKind]} />
          <span className="hint">
            {projectName !== undefined ? `${projectName} · ${item.sourceLabel}` : item.sourceLabel}
          </span>
        </div>
        {showSourceLink &&
          (item.sourceKind === MemoryCandidateSourceKind.GitReview ? (
            <Link to={ROUTES.gitReview} params={{ reviewId: item.sourceId }} className="link">
              {C.candidatesOpenSource}
            </Link>
          ) : (
            <Link to={ROUTES.task} params={{ taskId: item.sourceId }} className="link">
              {C.candidatesOpenSource}
            </Link>
          ))}
      </div>
      <textarea
        className={`input ${styles.textarea}`}
        aria-label={C.content}
        maxLength={ASSISTANT_MEMORY_MAX_CHARS}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        disabled={busy}
      />
      {(accept.isError || dismiss.isError) && <ErrorState error={accept.error ?? dismiss.error} />}
      <div className={styles.actions}>
        <Button size="sm" variant="ghost" disabled={busy} pending={dismiss.isPending} onClick={() => dismiss.mutate()}>
          {C.candidatesDismiss}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={busy || draft.trim().length === 0}
          pending={accept.isPending}
          onClick={() => accept.mutate()}
        >
          {C.candidatesAccept}
        </Button>
      </div>
    </li>
  );
}

/** Task result card block: shows extracted pending candidates for this task (hidden when empty). */
export function TaskMemoryCandidates({ taskId }: { taskId: string }) {
  const query = useQuery({
    queryKey: queryKeys.memoryCandidates({ sourceId: taskId, status: MemoryCandidateStatus.Pending }),
    queryFn: async () =>
      (await callOperation(listMemoryCandidatesOp, { sourceId: taskId, status: MemoryCandidateStatus.Pending })).items,
  });
  if (!query.data || query.data.length === 0) return null;
  return (
    <section className={styles.section} aria-label={C.candidatesTaskTitle}>
      <h3 className="sec-t">{C.candidatesTaskTitle}</h3>
      <p className="hint">{C.candidatesTaskHint}</p>
      <ul className={styles.list}>
        {query.data.map((item) => (
          <CandidateRow key={item.id} item={item} projectName={undefined} showSourceLink={false} />
        ))}
      </ul>
    </section>
  );
}

/** Memory page tab: lists all pending candidates across projects (or filtered by projectId). */
export function MemoryCandidatesList({
  projectId,
  projectNames,
}: {
  projectId: string;
  projectNames: ReadonlyMap<string, string>;
}) {
  const filter = {
    ...(projectId === '' ? {} : { projectId }),
    status: MemoryCandidateStatus.Pending,
  };
  const query = useQuery({
    queryKey: queryKeys.memoryCandidates(filter),
    queryFn: async () => (await callOperation(listMemoryCandidatesOp, filter)).items,
  });
  if (query.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const items = query.data ?? [];
  if (items.length === 0) return <p className="hint">{C.candidatesEmpty}</p>;
  return (
    <div className="col">
      <p className="hint">{C.candidatesSubtitle}</p>
      <ul className={styles.list}>
        {items.map((item) => (
          <CandidateRow
            key={item.id}
            item={item}
            projectName={projectNames.get(item.projectId) ?? C.project}
            showSourceLink
          />
        ))}
      </ul>
    </div>
  );
}
