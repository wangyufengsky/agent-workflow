export type DebouncedSaver<T> = {
  schedule(payload: T): void;
  flush(): boolean;
  cancel(): void;
  isPending(): boolean;
};

/** Debounces edits while allowing callers to flush pending text on blur, switch, or unmount. */
export function createDebouncedSaver<T>(save: (payload: T) => void, delayMs = 450): DebouncedSaver<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { value: T } | null = null;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = (): boolean => {
    clearTimer();
    if (pending === null) return false;
    const { value } = pending;
    pending = null;
    save(value);
    return true;
  };

  return {
    schedule(payload: T) {
      pending = { value: payload };
      clearTimer();
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel() {
      clearTimer();
      pending = null;
    },
    isPending: () => pending !== null,
  };
}
