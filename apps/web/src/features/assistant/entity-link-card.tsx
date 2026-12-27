import {
  AttemptStatus,
  type DeckDTO,
  DeckStatus,
  EntityKind,
  type KnowledgeConversationDTO,
  KnowledgeSourceKind,
  STATUS_TONE,
  StatusTone,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { StatusBadge } from '../../components/status-badge.tsx';
import { ENTITY_COPY as C } from '../../copy/assistant.ts';
import { ATTEMPT_STATUS_LABEL } from '../../copy/attempts.ts';
import { BATCHES_COPY } from '../../copy/batches.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { DESIGN_STATUS_LABEL } from '../../copy/designs.ts';
import { INITIATIVE_STATUS_LABEL, INITIATIVES_COPY } from '../../copy/initiatives.ts';
import { KNOWLEDGE_COPY as K } from '../../copy/knowledge.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { frequencyText, SCHEDULE_STATUS_LABEL } from '../../copy/schedules.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { ACTIVITY_COPY } from '../../copy/workspace-activity.ts';
import { batchQuery } from '../batches/batches.queries.ts';
import { designQuery } from '../designs/designs.queries.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { isActiveReview, ReviewBadge } from '../git/git-parts.tsx';
import { initiativeQuery } from '../initiatives/initiatives.queries.ts';
import { knowledgeConversationQuery } from '../knowledge/knowledge.queries.ts';
import { deckCounts, deckStatusLabel, slideTitle } from '../ppt/deck-status.ts';
import { deckQuery } from '../ppt/ppt.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { scheduleQuery } from '../schedules/schedules.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { type CardInfo, type InlineLink, LinkCard } from './link-card.tsx';
import type { replyTarget } from './message-links.ts';
import { waitingFor } from './reading-position.ts';

type Target = NonNullable<ReturnType<typeof replyTarget>>;

export function knowledgeInfo(data: KnowledgeConversationDTO, turnId?: string): CardInfo {
  const turn = turnId ? data.turns.find((item) => item.id === turnId) : data.turns.at(-1);
  const sources = Object.values(KnowledgeSourceKind)
    .filter((source) => data.sources[source])
    .map((source) => K.sourceLabel[source]);
  const count = turnId && turn ? turn.citations.length : data.turns.reduce((n, t) => n + t.citations.length, 0);
  return {
    title: turnId && turn ? turn.question : data.title,
    badge: turn && <StatusBadge tone={STATUS_TONE.knowledgeTurn[turn.status]} label={K.status[turn.status]} />,
    meta: data.project.name,
    sources,
    detail: [turnId && turn ? C.turn(turn.seq) : K.turns(data.turns.length), K.citationCount(count)].join(' · '),
  };
}

export function deckInfo(deck: DeckDTO, slideId?: string): CardInfo {
  const counts = deckCounts(deck);
  const { status, slideCount: total, madeCount: done } = counts;
  const tone = STATUS_TONE.deck[status];
  const slide = slideId && deck.slides.find((item) => item.id === slideId);
  return {
    title: deck.title,
    badge: (
      <StatusBadge
        tone={tone}
        label={status === DeckStatus.Ready ? PPT_COPY.status[status] : deckStatusLabel(counts)}
      />
    ),
    meta: deck.project?.name,
    detail: slide ? C.page(slide.seq, slideTitle(slide)) : undefined,
    progress: { done, total, tone, label: C.pageProgress(done, total) },
  };
}

export function KnowledgeLinkCard({
  link,
  target,
}: {
  link: InlineLink;
  target: Extract<Target, { kind: 'knowledge_conversation' }>;
}) {
  return (
    <LinkCard
      link={link}
      query={knowledgeConversationQuery(target.id)}
      position={target}
      describe={(data) => ({
        ...knowledgeInfo(data, target.turnId),
        meta: `${COLLABORATION_COPY.kindLabel.knowledge} · ${data.project.name}`,
      })}
    />
  );
}

export function DeckLinkCard({ link, target }: { link: InlineLink; target: Extract<Target, { kind: 'deck' }> }) {
  return (
    <LinkCard
      link={link}
      query={deckQuery(target.id)}
      position={target}
      describe={(data) => ({
        ...deckInfo(data, target.slideId),
        meta: [C.kind.deck, data.project?.name].filter(Boolean).join(' · '),
      })}
    />
  );
}

export function ConversationLinkCard({ link, id }: { link: InlineLink; id: string }) {
  const projects = useQuery(projectsQuery);
  return (
    <LinkCard
      compact
      link={link}
      query={conversationsQuery}
      describe={(chats) => {
        const chat = chats.find((c) => c.id === id);
        if (!chat) return;
        const pending = waitingFor(chat) || chat.delegationWaiting;
        const tone = pending ? StatusTone.Wait : chat.busy ? StatusTone.Run : StatusTone.Idle;
        const label = pending
          ? COLLABORATION_COPY.waitingForReply
          : chat.busy
            ? WORKBENCH_COPY.running
            : ACTIVITY_COPY.idle;
        return {
          title: titleOf(chat),
          meta: projects.data?.find((p) => p.id === chat.projectId)?.name,
          badge: <StatusBadge tone={tone} label={label} />,
        };
      }}
    />
  );
}

/** 各类原件只负责从已有查询提取名称、状态和进度，交互与排版由同一个链接处理。 */
export function EntityLinkCard({
  link,
  target,
}: {
  link: InlineLink;
  target: Exclude<Target, { kind: 'citation' | 'task' | 'knowledge_conversation' | 'deck' | 'conversation' }>;
}) {
  const { kind, id } = target;
  const name = C.kind[kind];
  switch (kind) {
    case EntityKind.Initiative:
      return (
        <LinkCard
          position={target}
          link={link}
          query={initiativeQuery(id)}
          describe={(data) => ({
            title: data.title,
            key: data.key,
            badge: (
              <StatusBadge tone={STATUS_TONE.initiative[data.status]} label={INITIATIVE_STATUS_LABEL[data.status]} />
            ),
            meta: `${name} · ${data.project.name}`,
            progress: {
              done: data.doneCount,
              total: data.itemCount,
              tone: STATUS_TONE.initiative[data.status],
              label: INITIATIVES_COPY.progress(data.doneCount, data.itemCount),
            },
          })}
        />
      );
    case EntityKind.Design:
      return (
        <LinkCard
          position={target}
          link={link}
          query={designQuery(id)}
          describe={(data) => ({
            title: data.title,
            badge: <span>{DESIGN_STATUS_LABEL[data.status]}</span>,
            meta: [name, data.project?.name].filter(Boolean).join(' · '),
            detail: C.sections(data.doneSections, data.totalSections),
          })}
        />
      );
    case EntityKind.GitReview:
      return (
        <LinkCard
          position={target}
          link={link}
          query={gitReviewQuery(id)}
          describe={(data) => ({
            title: data.label,
            badge:
              isActiveReview(data) || data.status === AttemptStatus.Succeeded ? (
                <ReviewBadge review={data} />
              ) : (
                <StatusBadge tone={STATUS_TONE.attempt[data.status]} label={ATTEMPT_STATUS_LABEL[data.status]} />
              ),
            meta: name,
            detail: data.focus ?? undefined,
          })}
        />
      );
    case EntityKind.Batch:
      return (
        <LinkCard
          position={target}
          link={link}
          query={batchQuery(id)}
          describe={(data) => ({
            title: data.title,
            key: data.key,
            meta: `${name} · ${data.project.name}`,
            progress: {
              done: data.ended,
              total: data.total,
              tone: data.ended === data.total ? StatusTone.Ok : StatusTone.Run,
              label: BATCHES_COPY.progress(data.ended, data.total),
            },
          })}
        />
      );
    case EntityKind.Schedule:
      return (
        <LinkCard
          position={target}
          link={link}
          query={scheduleQuery(id, target.runId)}
          describe={(data) => ({
            title: data.title,
            badge: <StatusBadge tone={STATUS_TONE.schedule[data.status]} label={SCHEDULE_STATUS_LABEL[data.status]} />,
            meta: `${name} · ${data.project.name}`,
            detail: frequencyText(data.frequency),
          })}
        />
      );
  }
}
