import { describe, expect, it, vi } from 'vitest';
import { type PrintImage, waitForPrintImages } from './print-assets.ts';

function image(overrides: Partial<PrintImage> & { width?: number } = {}): PrintImage {
  const listeners = new Map<string, () => void>();
  const { width = 1280, ...rest } = overrides;
  return {
    complete: true,
    naturalWidth: width,
    decode: vi.fn(async () => undefined),
    addEventListener: vi.fn((type, listener) => {
      if (typeof listener === 'function') listeners.set(type, listener as () => void);
    }),
    removeEventListener: vi.fn((type) => listeners.delete(type)),
    ...rest,
  };
}

describe('打印前等待 PPT 模板图片', () => {
  it('等待尚未加载的图片，再解码后完成', async () => {
    let finishLoad: (() => void) | undefined;
    let loaded = false;
    let intrinsicWidth = 0;
    const pending: PrintImage = {
      get complete() {
        return loaded;
      },
      get naturalWidth() {
        return intrinsicWidth;
      },
      decode: vi.fn(async () => undefined),
      addEventListener: vi.fn((type, listener, options) => {
        if (type === 'load' && options && typeof options === 'object' && options.once) {
          finishLoad = listener as () => void;
        }
      }),
      removeEventListener: vi.fn(),
    };
    const ready = waitForPrintImages([pending]);
    expect(finishLoad).toBeTypeOf('function');
    loaded = true;
    intrinsicWidth = 1280;
    finishLoad?.();
    await ready;
    expect(pending.decode).toHaveBeenCalledOnce();
  });

  it('已加载完成的图片直接解码', async () => {
    const ready = image();
    await waitForPrintImages([ready]);
    expect(ready.decode).toHaveBeenCalledOnce();
    expect(ready.addEventListener).not.toHaveBeenCalled();
  });

  it('加载失败时明确拒绝，不进入打印', async () => {
    let fail: (() => void) | undefined;
    const broken = image({
      complete: false,
      naturalWidth: 0,
      addEventListener: vi.fn((type, listener) => {
        if (type === 'error') fail = listener as () => void;
      }),
    });
    const ready = waitForPrintImages([broken]);
    fail?.();
    await expect(ready).rejects.toThrow('PPT template image failed to load');
  });

  it('浏览器无法解码时拒绝', async () => {
    const corrupt = image({ decode: vi.fn(async () => Promise.reject(new Error('decode failed'))) });
    await expect(waitForPrintImages([corrupt])).rejects.toThrow('decode failed');
  });
});
