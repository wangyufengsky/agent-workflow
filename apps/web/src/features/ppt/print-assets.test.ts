import { describe, expect, it } from 'vitest';
import { type PrintImage, waitForPrintImages } from './print-assets.ts';

function fakeImage(init: { complete?: boolean; naturalWidth?: number; decodeError?: Error } = {}): PrintImage & {
  emit(type: 'load' | 'error'): void;
} {
  const listeners = new Map<string, Set<() => void>>();
  const img = {
    complete: init.complete ?? false,
    naturalWidth: init.naturalWidth ?? 1280,
    decode: () => (init.decodeError === undefined ? Promise.resolve() : Promise.reject(init.decodeError)),
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(typeof fn === 'function' ? () => fn(new Event(type)) : () => fn.handleEvent(new Event(type)));
      listeners.set(type, set);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
    emit(type: 'load' | 'error') {
      img.complete = true;
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  return img;
}

describe('waitForPrintImages', () => {
  it('等待未完成图片加载并解码', async () => {
    const img = fakeImage({ complete: false, naturalWidth: 1280 });
    const pending = waitForPrintImages([img]);
    img.emit('load');
    await expect(pending).resolves.toBeUndefined();
  });

  it('已加载图片直接解码成功', async () => {
    await expect(waitForPrintImages([fakeImage({ complete: true, naturalWidth: 1280 })])).resolves.toBeUndefined();
  });

  it('加载失败或 naturalWidth 为 0 时明确拒绝', async () => {
    const broken = fakeImage({ complete: true, naturalWidth: 0 });
    await expect(waitForPrintImages([broken])).rejects.toThrow('failed to load');

    const errored = fakeImage({ complete: false });
    const pending = waitForPrintImages([errored]);
    errored.emit('error');
    await expect(pending).rejects.toThrow('failed to load');
  });

  it('解码失败时抛出解码错误', async () => {
    const badDecode = fakeImage({ complete: true, naturalWidth: 1280, decodeError: new Error('corrupt png') });
    await expect(waitForPrintImages([badDecode])).rejects.toThrow('corrupt png');
  });
});
