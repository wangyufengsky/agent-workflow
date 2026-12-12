import { useRef, useState, useSyncExternalStore } from 'react';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import styles from './session-rail.module.css';

export function useWide(min: number) {
  const query = window.matchMedia(`(min-width: ${min}px)`);
  return useSyncExternalStore(
    (listener) => {
      query.addEventListener('change', listener);
      return () => query.removeEventListener('change', listener);
    },
    () => query.matches,
  );
}

export function usePanelOpen(key: string, initial: boolean) {
  const [open, setOpen] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? initial : stored === 'true';
  });
  return [
    open,
    (value: boolean) => {
      setOpen(value);
      localStorage.setItem(key, String(value));
    },
  ] as const;
}

export function usePane(side: 'sessions' | 'work' | 'browser', initial: number, min: number, max: number) {
  const storageKey = `aw.width.${side}`;
  const limit = (n: number) => Math.max(min, Math.min(max, n));
  const [width, setWidth] = useState(() => {
    const value = Number(localStorage.getItem(storageKey));
    return value >= min && value <= max ? value : initial;
  });
  const start = useRef({ x: 0, width });
  const move = (value: number) => {
    const next = limit(value);
    setWidth(next);
    localStorage.setItem(storageKey, String(next));
  };
  const left = side === 'sessions';
  return {
    width,
    handle: (
      <input
        type="range"
        min={min}
        max={max}
        value={width}
        step={1}
        aria-label={left ? C.leftResize : C.rightResize}
        className={styles.resize}
        data-left={left || undefined}
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.focus();
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { x: e.clientX, width };
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            move(start.current.width + (e.clientX - start.current.x) * (left ? 1 : -1));
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            move(width + ((e.key === 'ArrowRight') === left ? 16 : -16));
          }
        }}
        onChange={(e) => move(e.target.valueAsNumber)}
      />
    ),
  };
}
