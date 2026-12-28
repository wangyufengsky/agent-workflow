import { type ReactElement, useId, useLayoutEffect, useRef, useState } from 'react';
import { STREAM_COPY as C } from '../../copy/attempts.ts';
import styles from './stream.module.css';

/** 只在正文超过预览行数时显示开关。有标题时把开关放在标题旁，方便滚动正文后收起。 */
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
  const id = useId();
  const ref = useRef<HTMLParagraphElement>(null);
  const hasHeading = heading !== undefined;
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  // 分屏或调整侧栏宽度会改变换行。正文更新时即使预览高度不变也要重新判断。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文和行数决定实际溢出。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      // 靠近消息区底部时也让刚展开的卡片完整可读。
      if (hasHeading) el.parentElement?.scrollIntoView({ block: 'nearest' });
      return;
    }
    el.scrollTop = 0;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, lines, open, hasHeading]);
  const toggle = (long || open) && (
    <button
      type="button"
      className={styles.more}
      aria-controls={id}
      aria-expanded={open}
      onClick={() => setOpen(!open)}
    >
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
      <p id={id} ref={ref} className={styles.clamped} data-open={open} style={{ WebkitLineClamp: lines }}>
        {text}
      </p>
      {!heading && toggle}
    </div>
  );
}
