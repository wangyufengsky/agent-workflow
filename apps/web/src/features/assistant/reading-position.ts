import type { AssistantConversationDTO, TranscriptEntry } from '@aw/shared';
import { useLayoutEffect, useState } from 'react';
import { create } from 'zustand';
import type { useStickToBottom } from '../stream/use-stick-to-bottom.ts';
import type { useAssistantHistory } from './assistant.queries.ts';

type Position = { key: string; offset?: number; expandTool?: boolean };
const saved = new Map<string, Position>();
const useTarget = create<{ target: { id: string; position: Position | 'latest' } | null }>(() => ({ target: null }));

export function locateMessage(id: string, key: string, expandTool = false) {
  useTarget.setState({ target: { id, position: { key, expandTool } } });
}

// 只有当前输入框成功发出消息才跟随新回复。其他窗口的提问和后台回传仍保留阅读位置。
export function followReply(id: string) {
  saved.delete(id);
  useTarget.setState({ target: { id, position: 'latest' } });
}

// 处理请求、查看工具或返回来源时直接打开原会话，普通会话保留原链接。
export function originalSession({
  id,
  delegationParentId,
}: Pick<AssistantConversationDTO, 'id' | 'delegationParentId'>) {
  return { conversation: id, original: delegationParentId ? true : undefined };
}

export function waitingFor(c: AssistantConversationDTO) {
  return c.pendingPermissions[0]?.permissionId ?? c.pendingConfirmationIds[0];
}

export function locationKey(entry: TranscriptEntry) {
  if ('partId' in entry) return entry.partId;
  if ('confirmationId' in entry.data) return entry.data.confirmationId;
  if ('permissionId' in entry.data) return entry.data.permissionId;
  return String(entry.seq);
}

/** 滚动锚点相对消息保存，切到另一种面板宽度时仍能继续读。检索定位按历史游标补齐旧页。 */
export function useReadingPosition(
  id: string,
  stick: ReturnType<typeof useStickToBottom>,
  pages: ReturnType<typeof useAssistantHistory>['pages'],
  loadingConfirmations: boolean,
) {
  const [resume, setResume] = useState(() => saved.get(id));
  const target = useTarget((s) => (s.target?.id === id ? s.target.position : undefined));
  const position = target ?? resume;
  useLayoutEffect(() => {
    const feed = stick.ref.current;
    if (!feed || !position) return;
    if (position === 'latest') {
      stick.toLatest();
      setResume(undefined);
      useTarget.setState({ target: null });
      return;
    }
    // 从业务页回跳时侧栏可能仍在显示同一段对话。定位请求只交给主对话，不能被退场中的侧栏提前消费。
    if (target && !feed.closest('main')) return;
    const key = CSS.escape(position.key);
    const item = feed.querySelector<HTMLElement>(`[data-message-key="${key}"], [data-source-seq="${key}"]`);
    if (!item && loadingConfirmations) return;
    if (!item && pages.hasNextPage) {
      if (!pages.isFetchingNextPage && !pages.isFetchNextPageError) void pages.fetchNextPage();
      return;
    }
    if (item) {
      const foldedSelector = 'details[data-execution]:not([open]), details[data-exploration]:not([open])';
      const foldedAncestors: HTMLDetailsElement[] = [];
      let ancestor = item.closest<HTMLDetailsElement>(foldedSelector);
      while (ancestor) {
        foldedAncestors.push(ancestor);
        ancestor = ancestor.parentElement?.closest<HTMLDetailsElement>(foldedSelector) ?? null;
      }
      const outermostFolded = foldedAncestors.at(-1);
      // 仅显式定位打开历史或探索分组。切换会话后恢复阅读位置时，停在折叠摘要。
      if (position.offset === undefined) {
        for (const group of foldedAncestors) group.open = true;
        if (position.expandTool) {
          const tool = item.querySelector<HTMLDetailsElement>('details[data-tool]');
          if (tool) {
            const folded = tool.parentElement?.closest('details');
            if (folded) folded.open = true;
            tool.open = true;
          }
        }
        item.scrollIntoView({ block: 'center' });
        // 抽屉退场时由抽屉交还焦点。历史晚到时仍滚到原消息，保留用户在分屏中继续编辑的光标。
        const editing = document.activeElement?.matches('main aside :read-write');
        if (!editing && !item.closest('[aria-hidden="true"]')) item.focus({ preventScroll: true });
      } else
        feed.scrollTop +=
          (outermostFolded ?? item).getBoundingClientRect().top - feed.getBoundingClientRect().top - position.offset;
      stick.onScroll();
    }
    setResume(undefined);
    if (target) useTarget.setState({ target: null });
  }, [stick, pages, position, target, loadingConfirmations]);

  return () => {
    stick.onScroll();
    const feed = stick.ref.current;
    if (!feed || position) return;
    if (feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 1) {
      saved.delete(id);
      return;
    }
    const top = feed.getBoundingClientRect().top;
    const item = Array.from(feed.querySelectorAll<HTMLElement>('[data-message-key]')).find(
      (el) => el.getBoundingClientRect().bottom > top,
    );
    if (item?.dataset.messageKey)
      saved.set(id, { key: item.dataset.messageKey, offset: item.getBoundingClientRect().top - top });
  };
}
