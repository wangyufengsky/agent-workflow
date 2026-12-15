import type { AssistantConversationDTO } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { RULES_COPY as C, describeRule, RUN_STATUS, ruleSummary } from '../../copy/session-rules.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { rulesQuery } from './continuity.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { ExchangeWait } from './exchange-wait.tsx';
import { FollowTask } from './follow-task.tsx';
import { originalSession } from './reading-position.ts';
import { RuleEditor } from './rule-editor.tsx';
import { openPanel } from './workspace-state.ts';

export function RulePanel({ conversation: c }: { conversation?: AssistantConversationDTO }) {
  const query = useInfiniteQuery(rulesQuery(c?.id)),
    chats = useQuery(conversationsQuery),
    projects = useQuery(projectsQuery);
  const [editing, edit] = useState<string>();
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  const chatById = new Map(chats.data?.map((chat) => [chat.id, chat])),
    projectById = new Map(projects.data?.map((p) => [p.id, p]));
  const ownerTitle = (id: string) => {
    const chat = c?.id === id ? c : chatById.get(id);
    return chat ? titleOf(chat) : id.slice(0, 8);
  };
  const rule = rows.find((row) => row.id === editing);
  const owner = rule?.ownerId ?? c?.id;
  return (
    <section className={c ? s.panel : s.stack} aria-label={c ? C.chatTab : C.chatHeading}>
      <div className={s.header}>
        <h2>{c ? C.title : C.chatHeading}</h2>
        {c && !c.archived && !c.delegationParentId && (
          <IconButton icon="plus" label={C.create} onClick={() => edit('new')} />
        )}
      </div>
      {c && !c.archived && !c.delegationParentId && <FollowTask owner={c} />}
      {c && <ExchangeWait id={c.id} showLast />}
      {query.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {!rows.length && query.isSuccess && <p className={s.quiet}>{c ? C.empty : C.emptyAll}</p>}
      <div className={s.lines}>
        {rows.map((row) => (
          <div key={row.id} className={s.pick}>
            <button
              type="button"
              className={s.line}
              onClick={() => edit(row.id)}
              title={row.title || C.unavailable(row.id)}
            >
              <Icon name="clock" />
              <span className={s.copy}>
                <strong>{row.title || C.unavailable(row.id)}</strong>
                <span>{ruleSummary(row)}</span>
                {row.latest && (
                  <span>
                    {C.record} · {RUN_STATUS[row.latest.status]}
                  </span>
                )}
              </span>
              <span className={s.mark}>{row.spec ? describeRule(row.spec.frequency) : C.repair}</span>
              <Icon name="chevRight" size="sm" />
            </button>
            {!c && (
              <div className={s.meta}>
                <span>
                  {row.projectId
                    ? (projectById.get(row.projectId)?.name ?? row.projectId.slice(0, 8))
                    : C.withoutProject}
                  {' · '}
                  {ownerTitle(row.ownerId)}
                </span>
                <Link
                  to={ROUTES.home}
                  search={originalSession({ id: row.ownerId })}
                  onClick={() => openPanel(row.ownerId, 'rules')}
                >
                  {C.back}
                </Link>
              </div>
            )}
          </div>
        ))}
      </div>
      {query.hasNextPage && (
        <Button size="sm" pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {C.load}
        </Button>
      )}
      {c && <Link to={ROUTES.schedules}>{C.all}</Link>}
      {owner && editing && (editing === 'new' || rule) && (
        <RuleEditor
          key={editing}
          owner={owner}
          ownerTitle={ownerTitle(owner)}
          projectId={rule ? rule.projectId : c?.projectId}
          fromList={!c}
          rule={rule}
          close={() => edit(undefined)}
        />
      )}
    </section>
  );
}
