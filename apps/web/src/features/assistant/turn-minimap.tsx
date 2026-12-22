import type { TranscriptEntry } from '@aw/shared';
import {
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import styles from './turn-minimap.module.css';
import { extractConversationTurns, formatTurnTime, tickWidthFor } from './turn-minimap.ts';

const MIN_TURNS_TO_SHOW = 2;
const MIN_CONTAINER_WIDTH = 340;
const CARD_HALF_HEIGHT_ESTIMATE = 74;

/**
 * Right-edge conversation turn minimap: horizontal tick bars with a fisheye wave expansion
 * on hover, a floating preview card to the left, and smooth click-to-jump navigation.
 */
export function TurnMinimap({
  entries,
  feedRef,
  onJump,
}: {
  entries: readonly TranscriptEntry[];
  feedRef: RefObject<HTMLDivElement | null>;
  onJump?: (() => void) | undefined;
}) {
  const turns = useMemo(() => extractConversationTurns(entries), [entries]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [cardTop, setCardTop] = useState<number>(0);
  const [feedWidth, setFeedWidth] = useState<number>(MIN_CONTAINER_WIDTH);
  const wrapRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const tickRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const computeActive = useCallback(() => {
    const feed = feedRef.current;
    if (!feed || turns.length < MIN_TURNS_TO_SHOW) return;
    setFeedWidth(feed.clientWidth);

    // At the bottom of the stream, always highlight the latest turn.
    if (feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 24) {
      setActiveIndex(turns.length - 1);
      return;
    }

    const feedRect = feed.getBoundingClientRect();
    const threshold = feedRect.top + Math.min(feed.clientHeight * 0.35, 220);
    let current = 0;

    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i];
      if (!turn) continue;
      const el = feed.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(turn.messageKey)}"]`);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= threshold) {
        current = i;
      } else {
        break;
      }
    }
    setActiveIndex(current);
  }, [feedRef, turns]);

  useEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        computeActive();
      });
    };
    computeActive();
    feed.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(feed);
    return () => {
      feed.removeEventListener('scroll', schedule);
      observer.disconnect();
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [feedRef, computeActive]);

  // Keep activeIndex in bounds when switching or truncating turns.
  const safeActiveIndex = turns.length === 0 ? 0 : Math.min(activeIndex, turns.length - 1);
  const safeHoveredIndex =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < turns.length ? hoveredIndex : null;

  // Keep the active turn's tick visible when a long conversation overflows the rail's height.
  useEffect(() => {
    if (turns.length < MIN_TURNS_TO_SHOW || safeHoveredIndex !== null) return;
    const rail = railRef.current;
    const activeTick = tickRefs.current[safeActiveIndex];
    if (!rail || !activeTick || rail.scrollHeight <= rail.clientHeight) return;
    const targetTop = activeTick.offsetTop - (rail.clientHeight - activeTick.offsetHeight) / 2;
    rail.scrollTop = Math.max(0, Math.min(rail.scrollHeight - rail.clientHeight, targetTop));
  }, [safeActiveIndex, safeHoveredIndex, turns.length]);

  const updatePreviewAnchor = useCallback(
    (index: number) => {
      const wrap = wrapRef.current;
      const tick = tickRefs.current[index];
      const feed = feedRef.current;
      if (!wrap || !tick) return;
      const wrapRect = wrap.getBoundingClientRect();
      const tickRect = tick.getBoundingClientRect();
      const rawCenter = tickRect.top + tickRect.height / 2 - wrapRect.top;

      if (!feed) {
        setCardTop(rawCenter);
        return;
      }
      const feedRect = feed.getBoundingClientRect();
      const minTop = feedRect.top - wrapRect.top + CARD_HALF_HEIGHT_ESTIMATE + 12;
      const maxTop = feedRect.bottom - wrapRect.top - CARD_HALF_HEIGHT_ESTIMATE - 12;
      if (minTop >= maxTop) {
        setCardTop((minTop + maxTop) / 2);
      } else {
        setCardTop(Math.max(minTop, Math.min(maxTop, rawCenter)));
      }
    },
    [feedRef],
  );

  const handleEnter = (index: number) => {
    setHoveredIndex(index);
    updatePreviewAnchor(index);
  };

  const handleJump = (index: number) => {
    const turn = turns[index];
    const feed = feedRef.current;
    if (!turn || !feed) return;
    const el = feed.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(turn.messageKey)}"]`);
    if (!el) return;
    const top = el.getBoundingClientRect().top - feed.getBoundingClientRect().top + feed.scrollTop - 16;
    feed.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    if (!el.closest('[aria-hidden="true"]')) el.focus({ preventScroll: true });
    setActiveIndex(index);
    onJump?.();
  };

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' && index < turns.length - 1) {
      e.preventDefault();
      tickRefs.current[index + 1]?.focus();
    } else if (e.key === 'ArrowUp' && index > 0) {
      e.preventDefault();
      tickRefs.current[index - 1]?.focus();
    } else if (e.key === 'Escape') {
      setHoveredIndex(null);
      e.currentTarget.blur();
    }
  };

  if (turns.length < MIN_TURNS_TO_SHOW || (feedWidth > 0 && feedWidth < MIN_CONTAINER_WIDTH)) return null;

  const hoveredTurn = safeHoveredIndex !== null ? turns[safeHoveredIndex] : undefined;
  const cardMaxWidth = Math.max(196, Math.min(300, (feedWidth || 640) - 68));
  const cardStyle = {
    top: `${cardTop}px`,
    '--minimap-card-max': `${cardMaxWidth}px`,
  } as CSSProperties;

  return (
    <div ref={wrapRef} className={styles.wrap} data-testid="conversation-turn-minimap">
      {hoveredTurn !== undefined && (
        <div className={styles.card} style={cardStyle} role="tooltip" data-testid="turn-minimap-preview">
          <p className={styles.prompt}>{hoveredTurn.prompt}</p>
          {hoveredTurn.reply ? (
            <p className={styles.reply}>{hoveredTurn.reply}</p>
          ) : (
            <p className={styles.replyEmpty}>{C.turnNav.noReply}</p>
          )}
          <div className={styles.meta}>
            <span className={styles.counter}>{C.turnNav.counter(hoveredTurn.index, turns.length)}</span>
            {hoveredTurn.ts > 0 && <time>{formatTurnTime(hoveredTurn.ts)}</time>}
          </div>
        </div>
      )}
      <nav
        ref={railRef}
        className={styles.rail}
        aria-label={C.turnNav.label}
        onMouseLeave={() => setHoveredIndex(null)}
        onScroll={() => {
          if (safeHoveredIndex !== null) updatePreviewAnchor(safeHoveredIndex);
        }}
      >
        {turns.map((turn, index) => {
          const isActive = index === safeActiveIndex;
          const isHovered = index === safeHoveredIndex;
          const isNear = safeHoveredIndex !== null && Math.abs(index - safeHoveredIndex) <= 2 && !isHovered;
          const width = tickWidthFor(index, safeActiveIndex, safeHoveredIndex);
          return (
            <button
              key={turn.messageKey}
              ref={(node) => {
                tickRefs.current[index] = node;
              }}
              type="button"
              className={styles.tick}
              data-active={isActive || undefined}
              data-hovered={isHovered || undefined}
              data-near={isNear || undefined}
              aria-current={isActive ? 'true' : undefined}
              aria-label={C.turnNav.itemLabel(turn.index, turns.length, turn.prompt)}
              onMouseEnter={() => handleEnter(index)}
              onFocus={() => handleEnter(index)}
              onBlur={() => setHoveredIndex((cur) => (cur === index ? null : cur))}
              onKeyDown={(e) => handleKeyDown(index, e)}
              onClick={() => handleJump(index)}
            >
              <span className={styles.bar} style={{ width: `${width}px` }} aria-hidden="true" />
            </button>
          );
        })}
      </nav>
    </div>
  );
}
