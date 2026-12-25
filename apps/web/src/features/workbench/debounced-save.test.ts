import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDebouncedSaver } from './debounced-save.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('debounces rapid edits and saves only the latest value', () => {
  const save = vi.fn();
  const saver = createDebouncedSaver<{ text: string }>(save, 450);

  saver.schedule({ text: 'a' });
  vi.advanceTimersByTime(300);
  saver.schedule({ text: 'ab' });
  expect(save).not.toHaveBeenCalled();
  expect(saver.isPending()).toBe(true);

  vi.advanceTimersByTime(449);
  expect(save).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ text: 'ab' });
  expect(saver.isPending()).toBe(false);
});

it('flushes pending edits immediately on unmount/switch without double-firing later', () => {
  const save = vi.fn();
  const saver = createDebouncedSaver<{ text: string }>(save, 450);

  saver.schedule({ text: 'unsaved' });
  expect(saver.flush()).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ text: 'unsaved' });
  expect(saver.isPending()).toBe(false);

  vi.advanceTimersByTime(1000);
  expect(save).toHaveBeenCalledTimes(1);
  expect(saver.flush()).toBe(false);
});

it('cancels pending edits when superseded by an immediate save', () => {
  const save = vi.fn();
  const saver = createDebouncedSaver<{ text: string }>(save, 450);

  saver.schedule({ text: 'stale' });
  saver.cancel();
  expect(saver.isPending()).toBe(false);

  vi.advanceTimersByTime(1000);
  expect(save).not.toHaveBeenCalled();
});
