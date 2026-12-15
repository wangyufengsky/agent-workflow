import type { AssistantConversationDTO, TranscriptEntry } from '@aw/shared';
import { useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { useStickToBottom } from '../stream/use-stick-to-bottom.ts';
import type { useAssistantHistory } from './assistant.queries.ts';

type Position = { key: string; offset?: number; expandTool?: boolean };
const saved = new Map<string, Position>();
const useTarget = create<{ target: { id: string; position: Position } | null }>(() => ({ target: null }));

export function locateMessage(id: string, key: string, expandTool = false) {
  useTarget.setState({ target: { id, position: { key, expandTool } } });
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

/** 缩放、分屏或输入框换行只改变消息区尺寸，不一定产生新的消息版本。 */
export function useResizeFollow(stick: ReturnType<typeof useStickToBottom>, welcome: boolean, onScroll: () => void) {
  const pinned = useRef<{ width: number; height: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const feed = stick.ref.current;
    if (welcome || !feed || !stick.following) return;
    const remember = () => {
      pinned.current = { width: feed.clientWidth, height: feed.clientHeight, top: feed.scrollTop };
    };
    remember();
    const observer = new ResizeObserver(() => {
      // 显式定位的消息可能正好在跟随阈值内。缩窄窗口时保留这个阅读位置。
      if (!feed.querySelector('[data-message-key]:focus')) feed.scrollTop = feed.scrollHeight;
      remember();
    });
    observer.observe(feed);
    return () => {
      observer.disconnect();
      pinned.current = null;
    };
  }, [welcome, stick.following, stick.ref]);

  return () => {
    const feed = stick.ref.current;
    const box = pinned.current;
    if (feed && box) {
      // 原生缩放时，滚动坐标的像素舍入可能先于 ResizeObserver 触发 scroll。
      // 此时由尺寸回调继续跟随，真实上翻和显式定位仍按正常阅读处理。
      const resized = feed.clientHeight !== box.height || feed.clientWidth !== box.width;
      if (resized && Math.abs(feed.scrollTop - box.top) <= 1 && !feed.querySelector('[data-message-key]:focus')) return;
      box.top = feed.scrollTop;
    }
    onScroll();
  };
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
      const history = item.closest<HTMLDetailsElement>('details[data-execution]:not([open])');
      // 仅显式定位打开历史。切换会话后恢复阅读位置时，停在折叠摘要。
      if (position.offset === undefined) {
        if (history) history.open = true;
        if (position.expandTool) {
          const tool = item.querySelector<HTMLDetailsElement>('details[data-tool]');
          if (tool) {
            const folded = tool.parentElement?.closest('details');
            if (folded) folded.open = true;
            tool.open = true;
          }
        }
        item.scrollIntoView({ block: 'center' });
        // 待处理与窄屏会话栏在抽屉中打开，退场时焦点仍由抽屉管理。
        if (!item.closest('[aria-hidden="true"]')) item.focus({ preventScroll: true });
      } else
        feed.scrollTop +=
          (history ?? item).getBoundingClientRect().top - feed.getBoundingClientRect().top - position.offset;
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
