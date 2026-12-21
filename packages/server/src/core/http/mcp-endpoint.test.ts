import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { startProgressHeartbeat } from './mcp-endpoint.ts';

describe('startProgressHeartbeat', () => {
  it('按固定间隔递增推送进度，调用停止后不再触发', async () => {
    const clock = createFakeClock();
    const sent: number[] = [];
    const errors: unknown[] = [];
    const controller = new AbortController();

    const stop = startProgressHeartbeat({
      clock,
      intervalMs: 15_000,
      signal: controller.signal,
      sendProgress: async (progress) => {
        sent.push(progress);
      },
      onError: (err) => errors.push(err),
    });

    clock.advance(15_000);
    clock.advance(15_000);
    await Promise.resolve();
    expect(sent).toEqual([1, 2]);
    expect(errors).toEqual([]);

    stop();
    clock.advance(60_000);
    await Promise.resolve();
    expect(sent).toEqual([1, 2]);
  });

  it('发送进度心跳失败时报告错误并停止后续心跳，不静默吞错', async () => {
    const clock = createFakeClock();
    const sent: number[] = [];
    const reported: Array<{ err: unknown; progress: number }> = [];
    const controller = new AbortController();
    const failure = new Error('stream broken');

    startProgressHeartbeat({
      clock,
      intervalMs: 15_000,
      signal: controller.signal,
      sendProgress: async (progress) => {
        sent.push(progress);
        throw failure;
      },
      onError: (err, progress) => reported.push({ err, progress }),
    });

    clock.advance(15_000);
    await Promise.resolve();
    expect(sent).toEqual([1]);
    expect(reported).toEqual([{ err: failure, progress: 1 }]);

    clock.advance(45_000);
    await Promise.resolve();
    expect(sent).toEqual([1]);
    expect(reported).toHaveLength(1);
  });

  it('请求已中止后再发送失败时不误报错误且停止后续心跳', async () => {
    const clock = createFakeClock();
    const reported: unknown[] = [];
    const controller = new AbortController();
    let rejectSend!: (err: Error) => void;

    startProgressHeartbeat({
      clock,
      intervalMs: 15_000,
      signal: controller.signal,
      sendProgress: () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
      onError: (err) => reported.push(err),
    });

    clock.advance(15_000);
    controller.abort();
    rejectSend(new Error('connection closed'));
    await Promise.resolve();
    expect(reported).toEqual([]);

    clock.advance(45_000);
    await Promise.resolve();
    expect(reported).toEqual([]);
  });

  it('间隔小于等于 0 时不调度心跳', async () => {
    const clock = createFakeClock();
    const sent: number[] = [];
    const controller = new AbortController();

    startProgressHeartbeat({
      clock,
      intervalMs: 0,
      signal: controller.signal,
      sendProgress: async (progress) => {
        sent.push(progress);
      },
      onError: () => {},
    });

    clock.advance(60_000);
    await Promise.resolve();
    expect(sent).toEqual([]);
  });
});
