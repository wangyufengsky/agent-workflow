import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { delegationsQuery } from './collaboration.queries.ts';
import s from './development.module.css';
import { openPanel } from './workspace-state.ts';

/** 老链接与命中正文的检索均保留子会话原消息，补上实际委派目标与父对话入口。 */
export function DelegationSource({ childId, parentId }: { childId: string; parentId: string }) {
  const chats = useQuery(conversationsQuery);
  const available = chats.data?.some((chat) => chat.id === parentId);
  const list = useQuery({ ...delegationsQuery(parentId), enabled: !!available });
  if (!available) return available === false ? <div className={s.block}>{SESSION_COPY.parentRemoved}</div> : null;
  const job = list.data?.items.find((job) => job.childId === childId);
  return (
    <section className={s.block} aria-label={SESSION_COPY.child}>
      <div className={s.row}>
        <strong>{SESSION_COPY.child}</strong>
        {job && (
          <span className="ellipsis" title={job.goal}>
            {job.agent} · {job.goal}
          </span>
        )}
        <Link to={ROUTES.home} search={{ conversation: parentId }} onClick={() => openPanel(parentId, 'collaboration')}>
          {SESSION_COPY.parent}
        </Link>
      </div>
      {job && (
        <details>
          <summary>
            {C.expected} · {job.expected}
          </summary>
          <div className="hint">{job.directory}</div>
          {job.problem && <p>{job.problem}</p>}
          {job.result && <pre className={s.files}>{job.result}</pre>}
        </details>
      )}
      {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
    </section>
  );
}
