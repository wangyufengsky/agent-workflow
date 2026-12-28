import { type RefObject, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../components/button.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import s from './conversation-references.module.css';
import { useReferenceTarget } from './conversation-references.tsx';

function selected(feed: HTMLElement) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!feed.contains(range.commonAncestorContainer)) return;
  const parent = (node: Node) => (node instanceof Element ? node : node.parentElement);
  for (const node of [range.startContainer, range.endContainer]) {
    const element = parent(node);
    if (
      !element?.closest('[data-message-key]') ||
      element.closest('button, input, textarea, select, [contenteditable]')
    )
      return;
  }
  const text = selection.toString().trim();
  if (!text) return;
  const bounds = feed.getBoundingClientRect();
  const rect = range.getBoundingClientRect();
  if (!rect.height || rect.bottom < bounds.top || rect.top > bounds.bottom) return;
  const left = Math.max(48, Math.min(window.innerWidth - 48, rect.left + rect.width / 2));
  const top = rect.top > bounds.top + 40 ? rect.top - 38 : Math.min(window.innerHeight - 38, rect.bottom + 6);
  return { text, top, left };
}

/** 只在本消息流中提供操作。选择、复制和取消都不提交数据。 */
export function SelectionQuote({ feed }: { feed: RefObject<HTMLElement | null> }) {
  const target = useReferenceTarget();
  const [quote, show] = useState<ReturnType<typeof selected>>();
  useEffect(() => {
    const root = feed.current;
    if (!root || !target) return;
    const change = () => show(selected(root));
    const close = () => show(undefined);
    document.addEventListener('selectionchange', change);
    root.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('selectionchange', change);
      root.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [feed, target]);

  const add = useCallback(() => {
    if (!quote || !target?.current || !feed.current) return;
    target.current({ kind: 'message', text: quote.text }, feed.current);
    window.getSelection()?.removeAllRanges();
    show(undefined);
  }, [quote, target, feed]);
  useEffect(() => {
    if (!quote) return;
    // 第一次 Escape 只关引用浮层，保留右栏和当前阅读位置。
    const key = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') show(undefined);
      else if (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) add();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [quote, add]);

  if (!quote || !target) return null;
  return createPortal(
    <div className={s.selection} style={{ left: quote.left, top: quote.top }}>
      <Button
        size="sm"
        icon="quote"
        onMouseDown={(event) => event.preventDefault()}
        aria-keyshortcuts="Alt+Enter"
        title={C.context.quoteShortcut}
        onClick={add}
      >
        {C.context.quote}
      </Button>
    </div>,
    document.body,
  );
}
