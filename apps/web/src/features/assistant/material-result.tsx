import {
  answerExcerpt,
  type CollaborationDTO,
  DeckStatus,
  EntityKind,
  type EntityRef,
  ErrorCode,
  KnowledgeTurnStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId } from 'react';
import { ENTITY_ROUTES } from '../../app/entity-routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ENTITY_COPY as C } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { knowledgeConversationQuery } from '../knowledge/knowledge.queries.ts';
import { deckQuery } from '../ppt/ppt.queries.ts';
import s from './assistant.module.css';
import styles from './cards.module.css';
import { problemOf } from './collaboration-status.ts';
import { QuoteButton } from './conversation-references.tsx';
import { deckInfo, knowledgeInfo } from './entity-link-card.tsx';
import { byDetail, type Presence } from './entity-presence.ts';
import { followAssistant } from './handoff.ts';
import { type CardInfo, CardProgress } from './link-card.tsx';
import { WorkMenu } from './work-menu.tsx';
import { useOpenWork } from './work-navigation.ts';

type Material = Extract<CollaborationDTO, { kind: 'knowledge_conversation' | 'deck' }>;
type MaterialProps = { entity: EntityRef; work: Material | undefined };

function MaterialResult({
  entity,
  work,
  presence,
  info,
  answer,
  awaiting,
  problem,
  outline,
  researching,
}: MaterialProps & {
  presence: Presence;
  info: CardInfo | undefined;
  answer?: string | undefined;
  awaiting: boolean;
  problem: string | null | undefined;
  outline?: boolean;
  researching?: boolean;
}) {
  const navigate = useNavigate();
  const titleId = useId();
  const openWork = useOpenWork();
  const deleted = presence.state === 'deleted';
  const title = info?.title ?? entity.title;
  const deck = entity.kind === EntityKind.Deck;
  const route = ENTITY_ROUTES[entity.kind];
  // 标题沿用完整原件和上次阅读位置。处理授权和确认大纲时直接在原会话旁查看。
  function open(beside: boolean) {
    if (!work) return followAssistant(() => route.open(navigate, entity.id));
    const inboxId = beside && work.inboxIds[0];
    openWork(work, { beside, ...(inboxId && { inboxId }) });
  }
  const count = work ? work.inboxIds.length : 0;
  const action =
    count || awaiting
      ? { message: count ? COLLABORATION_COPY.requests(count) : C.permission, label: C.handle }
      : problem
        ? { message: problem, label: C.reviewFailure }
        : outline
          ? { message: C.outlineReady, label: C.confirmOutline }
          : undefined;
  return (
    <section
      className={`${styles.card} ${styles.result} ${s.work}`}
      data-testid="entity-card"
      aria-label={`${C.kind[entity.kind]}：${title}`}
      data-removed={deleted}
      data-status={deleted ? undefined : researching ? 'run' : outline ? 'wait' : undefined}
    >
      <div className={styles.cardHead}>
        <button
          className={s.materialOpen}
          type="button"
          aria-label={C.open}
          aria-describedby={titleId}
          title={title}
          disabled={deleted}
          onClick={() => open(false)}
        >
          <span className={styles.tile} data-tone={deck ? 'warn' : 'done'} aria-hidden="true">
            <Icon name={route.icon} />
          </span>
          <span className={styles.cardHeading}>
            <span className={styles.meta}>
              {deleted ? <span className={styles.chip}>{C.deleted}</span> : info?.badge}
              <span>{deck ? C.kind.deck : COLLABORATION_COPY.kindLabel.knowledge}</span>
              {info?.meta && <span className={s.source}>{info.meta}</span>}
              {info?.sources && (
                <span className={styles.meta}>
                  {info.sources.map((source) => (
                    <span className={styles.chip} key={source}>
                      {source}
                    </span>
                  ))}
                </span>
              )}
            </span>
            <span className={s.workTitle} id={titleId}>
              {title}
            </span>
            {answer && <span className="ellipsis">{answer}</span>}
            {info?.detail && <span className={styles.eyebrow}>{info.detail}</span>}
            {info?.progress && <CardProgress title={title} progress={info.progress} />}
          </span>
          <Icon name="chevRight" size="sm" />
        </button>
        {!deleted &&
          (work ? (
            <WorkMenu card item={work} />
          ) : (
            <QuoteButton citation={{ kind: 'card', text: [title, answer].filter(Boolean).join('\n') }} />
          ))}
      </div>
      {!deleted && action && (
        <button type="button" className={s.handle} data-problem={!!problem} onClick={() => open(true)}>
          <span>{action.message}</span>
          <span>
            {action.label}
            <Icon name="chevRight" size="sm" />
          </span>
        </button>
      )}
      {presence.state === 'error' && <ErrorState error={presence.error} />}
    </section>
  );
}

export function KnowledgeResult({ entity, work }: MaterialProps) {
  const query = useQuery(knowledgeConversationQuery(entity.id));
  const data = query.isSuccess ? query.data : undefined;
  const turn = data?.turns.at(-1);
  const status = turn?.status ?? work?.status;
  const problem = (work && problemOf(work)) || (turn?.attempt.error && ERROR_COPY[turn.attempt.error.code]);
  return (
    <MaterialResult
      entity={entity}
      work={work}
      presence={byDetail(query, ErrorCode.KnowledgeConversationNotFound)}
      info={data && knowledgeInfo(data)}
      researching={status === KnowledgeTurnStatus.Researching}
      answer={turn?.status === KnowledgeTurnStatus.Answered && turn.answer ? answerExcerpt(turn.answer) : undefined}
      awaiting={turn?.awaitingInput === true}
      problem={problem || (status === KnowledgeTurnStatus.Failed ? KNOWLEDGE_COPY.failed : null)}
    />
  );
}

export function DeckResult({ entity, work }: MaterialProps) {
  const query = useQuery(deckQuery(entity.id));
  const data = query.isSuccess ? query.data : undefined;
  const run = data?.runs.at(-1);
  const status = data?.status ?? work?.status;
  const problem = (work && problemOf(work)) || (run?.attempt.error && ERROR_COPY[run.attempt.error.code]);
  return (
    <MaterialResult
      entity={entity}
      work={work}
      presence={byDetail(query, ErrorCode.DeckNotFound)}
      info={data && deckInfo(data)}
      outline={status === DeckStatus.OutlineReady}
      awaiting={run?.awaitingInput === true}
      problem={problem || (status === DeckStatus.Failed ? PPT_COPY.outlineFailed : null)}
    />
  );
}
