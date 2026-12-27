import { EntityKind, type StatusTone, type WorkReference } from '@aw/shared';
import { type QueryKey, type UseQueryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { textOf } from '../../components/markdown.tsx';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { useMessageLinks } from './conversation-links.tsx';
import { followAssistant } from './handoff.ts';
import s from './task-link-card.module.css';
import { useOpenWork } from './work-navigation.ts';
import { openWorkspaceTab } from './workspace-state.ts';

export type InlineLink = { href: string; children: ReactNode };
type Position =
  | import('@aw/shared').BusinessReference
  | Extract<WorkReference, { kind: 'deck' | 'knowledge_conversation' | 'task' }>;

/** 只接管普通左键。原始 href 保留给复制、组合键、中键和带问题定位的节点链接。 */
export function AppLink({
  href,
  position,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; position?: Position | undefined }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const open = useOpenWork();
  const { id } = useMessageLinks();
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (position && id && window.location.pathname === ROUTES.home) {
          const related = client
            .getQueryData(allCollaborationsQuery.queryKey)
            ?.items.find(
              (item) => item.conversationId === id && item.kind === position.kind && item.id === position.id,
            );
          if (position.kind === EntityKind.Task) {
            // 保留任务标题原有跳转。明确指定节点时按完整地址打开，连同问题定位一起交给节点页。
            if (!position.nodeId) {
              if (related) return open(related);
              return openWorkspaceTab(id, { kind: 'task', id: position.id, title: props.title });
            }
          } else if (related) return open(related, { beside: true, position });
        }
        followAssistant(() => navigate({ href }));
      }}
    />
  );
}

export type CardInfo = {
  title: string;
  badge?: ReactNode;
  meta?: string | undefined;
  sources?: string[];
  detail?: string | undefined;
  key?: string;
  progress?: { done: number; total: number; label: string; tone: StatusTone };
};

/** 页数和步骤共用同一条进度条，尚无大纲或计划时不展示虚假的百分比。 */
export function CardProgress({ title, progress }: Pick<CardInfo, 'title' | 'progress'>) {
  if (!progress || progress.total === 0) return null;
  const { done, total, label, tone } = progress;
  return (
    <span className={s.progress}>
      <span
        className={s.bar}
        role="progressbar"
        aria-label={title}
        aria-valuenow={done}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuetext={label}
      >
        <span className={s.barFill} data-tone={tone} style={{ width: `${(done / total) * 100}%` }} />
      </span>
      <span className={s.progressText}>{label}</span>
    </span>
  );
}

/** 段落、列表和行内代码都可能包含链接。只在原链接里排列短语元素。 */
export function LinkCard<T, K extends QueryKey>({
  link,
  query,
  describe,
  position,
  compact,
}: {
  link: InlineLink;
  query: UseQueryOptions<T, Error, T, K>;
  describe: (value: T) => CardInfo | undefined;
  position?: Position;
  compact?: boolean;
}) {
  const result = useQuery({ ...query, retry: false });
  const { href, children } = link;
  const text = textOf(children).trim();
  if (result.isPending)
    return (
      <AppLink href={href} position={position} className={`${s.card} ${s.loading}`} aria-busy="true">
        <span className={s.skeletonDot} aria-hidden="true" />
        <span className={s.skeletonBar} aria-hidden="true" />
        <span className={s.loadingText}>{text || href}</span>
      </AppLink>
    );
  const info = result.isSuccess && describe(result.data);
  if (!info) return <AppLink href={href}>{children}</AppLink>;
  const { title, badge, meta, detail, progress, key, sources } = info;
  const custom = text && text !== href && text !== title;
  const label = [custom && text, key, title, detail, text === href && href].filter(Boolean).join(' · ');
  return (
    <AppLink href={href} position={position} title={title} className={s.card} aria-label={label} data-compact={compact}>
      <span className={s.head}>
        {badge && <span className={s.badgeWrap}>{badge}</span>}
        {key && <span className={s.key}>{key}</span>}
        {meta && <span className={s.meta}>{sources ? [meta, ...sources].join(' · ') : meta}</span>}
        {custom && <span className={s.customLabel}>{text}</span>}
      </span>
      <span className={s.titleRow}>
        <span className={s.title}>{title}</span>
        <span className={s.arrow} aria-hidden="true" />
      </span>
      {detail && <span className={s.detail}>{detail}</span>}
      {progress && <CardProgress title={title} progress={progress} />}
    </AppLink>
  );
}
