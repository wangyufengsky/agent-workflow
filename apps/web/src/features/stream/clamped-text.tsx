import { type ReactElement, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { STREAM_COPY as C } from '../../copy/attempts.ts';
import styles from './stream.module.css';

/** 按当前宽度实际排出的行数折叠，保留原文和行内链接。 */
export function useTextClamp(content: ReactNode, lines: number) {
  const id = useId();
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  // 分屏或调整侧栏宽度会改变换行。正文更新时即使预览高度不变也要重新判断。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文和行数决定实际溢出。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    el.scrollTop = 0;
    // 溢出裁剪不会移除 Tab 焦点。避免键盘选中隐藏链接后把预览滚到中间。
    const links = el.querySelectorAll<HTMLElement>('a, button');
    const measure = () => {
      const clipped = el.scrollHeight > el.clientHeight + 1;
      setLong(clipped);
      if (!links.length) return;
      const edge = el.getBoundingClientRect().bottom;
      for (const link of links) link.inert = clipped && link.getBoundingClientRect().top >= edge;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      for (const link of links) link.inert = false;
    };
  }, [content, lines, open]);
  return {
    open,
    paragraph: { id, ref, className: styles.clamped, 'data-open': open, style: { WebkitLineClamp: lines } },
    control: long || open ? { 'aria-controls': id, 'aria-expanded': open, onClick: () => setOpen(!open) } : null,
  };
}

/** 有标题时把开关放在标题旁，方便滚动正文后收起。 */
export function ClampedText({
  text,
  lines,
  className,
  heading,
}: {
  text: string;
  lines: number;
  className: string | undefined;
  heading?: ReactElement;
}) {
  const { open, paragraph, control } = useTextClamp(text, lines);
  const hasHeading = heading !== undefined;
  useLayoutEffect(() => {
    if (open && hasHeading) paragraph.ref.current?.parentElement?.scrollIntoView({ block: 'nearest' });
  }, [open, hasHeading, paragraph.ref]);
  const toggle = control && (
    <button type="button" className={styles.more} {...control}>
      {open ? C.less : C.more}
    </button>
  );
  return (
    <div className={className}>
      {heading && (
        <div className={styles.clampHeader}>
          {heading}
          {toggle}
        </div>
      )}
      <p {...paragraph}>{text}</p>
      {!heading && toggle}
    </div>
  );
}
