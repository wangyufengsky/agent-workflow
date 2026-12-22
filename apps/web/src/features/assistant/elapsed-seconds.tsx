import { useEffect, useState } from 'react';

const TICK_MS = 1000;

/** Formats elapsed seconds as `m:ss` (e.g. `0:06`, `2:14`). */
export function formatElapsedClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Formats a completed tool call duration (`4.6s`, `1m 12s`). Returns null under 1s to keep rows quiet. */
export function formatToolDuration(ms: number): string | null {
  if (ms < 1000) return null;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, '0')}s`;
}

/** Live 1-second elapsed timer for running tools and active assistant turns. */
export function ElapsedSeconds({ since, className }: { since: number; className?: string | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return <span className={className}>{formatElapsedClock(now - since)}</span>;
}
