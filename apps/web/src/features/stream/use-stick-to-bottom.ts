import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** Within this many pixels of the bottom the stream counts as at the bottom and keeps following. */
const BOTTOM_SLACK_PX = 48;

function scrollToEnd(el: HTMLElement | null) {
  if (el) el.scrollTop = el.scrollHeight;
}

/**
 * Keeps a scrolling box at its newest content while the user is at the bottom (25 §4.1). Scrolling up stops it;
 * `unseen` counts the items added since, and `toLatest` scrolls back down and follows again. `version` changes whenever
 * the content grows (a new item or longer text); `count` is the number of items.
 */
export function useStickToBottom(version: string, count: number) {
  const ref = useRef<HTMLDivElement>(null);
  // Items there were when the user scrolled away from the bottom; null while following.
  const [leftAt, setLeftAt] = useState<number | null>(null);
  const following = leftAt === null;

  // 手动滚近底部只恢复跟随。立即吸到底部会在按下和松开鼠标之间移走按钮。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在内容变化时自动贴底
  useLayoutEffect(() => {
    if (following) scrollToEnd(ref.current);
  }, [version]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (el === null) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK_PX;
    setLeftAt((at) => (atBottom ? null : (at ?? count)));
  }, [count]);

  const toLatest = useCallback(() => {
    scrollToEnd(ref.current);
    setLeftAt(null);
  }, []);

  return { ref, onScroll, following, unseen: leftAt === null ? 0 : Math.max(0, count - leftAt), toLatest };
}
