import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { delegationsQuery } from './collaboration.queries.ts';
import { delegationProblem } from './collaboration-status.ts';
import s from './development.module.css';
import { originalSession } from './reading-position.ts';
import { openPanel } from './workspace-state.ts';

/** 查看子会话原文时，提供返回直属委派的入口。 */
export function DelegationSource({ childId, parentId }: { childId: string; parentId: string }) {
  const chats = useQuery(conversationsQuery);
  const parent = chats.data?.find((chat) => chat.id === parentId);
  const list = useQuery({ ...delegationsQuery(parentId), enabled: !!parent });
  if (!parent) return chats.data ? <div className={s.block}>{SESSION_COPY.parentRemoved}</div> : null;
  const job = list.data?.items.find((job) => job.childId === childId);
  const problem = delegationProblem(job?.outcome ?? null);
  return (
    <section className={s.block} aria-label={SESSION_COPY.child}>
      <div className={s.delegationHead}>
        <div className={s.delegationTitle}>
          <strong>{SESSION_COPY.child}</strong>
          {job && <span className={s.delegationAgent}>{job.agent}</span>}
        </div>
        <Link
          className={s.delegationLink}
          to={ROUTES.home}
          search={originalSession(parent)}
          onClick={() => openPanel(parentId, 'collaboration')}
        >
          {SESSION_COPY.parent}
        </Link>
      </div>
      {job && <p className={s.delegationGoal}>{job.goal}</p>}
      {job && (
        <details className={s.delegationDetails}>
          <summary>
            {C.expected} · {job.expected}
          </summary>
          <div className="hint">{job.directory}</div>
          {problem && <p>{problem}</p>}
          {job.result && <pre className={s.files}>{job.result}</pre>}
        </details>
      )}
      {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
    </section>
  );
}
