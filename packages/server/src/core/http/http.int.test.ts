import { API_PREFIX, MCP_PROGRESS_INTERVAL_MS } from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { parseInput } from './errors.ts';
import { registerMcpEndpoint } from './mcp-endpoint.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let t: TestApp;
let mcpClock: FakeClock;
let slowToolStarted: ReturnType<typeof deferred>;
let slowToolRelease: ReturnType<typeof deferred>;
beforeEach(async () => {
  mcpClock = createFakeClock();
  slowToolStarted = deferred();
  slowToolRelease = deferred();
  t = await createTestApp({
    routes: (server) => {
      server.post(`${API_PREFIX}/__test/echo`, async (req) => parseInput(z.object({ n: z.number() }), req.body));
      server.get(`${API_PREFIX}/__test/boom`, async () => {
        throw new Error('kaboom');
      });
      registerMcpEndpoint(server, {
        path: '/mcp/__test_slow',
        name: 'test-slow',
        token: 'slow-token',
        clock: mcpClock,
        tools: {
          list: () => [
            {
              name: 'slow_op',
              description: 'slow test tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          async call(_name, _args, signal) {
            slowToolStarted.resolve();
            await new Promise<void>((resolve, reject) => {
              if (signal?.aborted) {
                reject(new Error('aborted'));
                return;
              }
              const onAbort = () => reject(new Error('aborted'));
              signal?.addEventListener('abort', onAbort, { once: true });
              void slowToolRelease.promise.then(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              });
            });
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
          },
        },
      });
    },
  });
});
afterEach(() => t.close());

describe('令牌认证', () => {
  it('带正确令牌时返回健康状态', async () => {
    const res = await t.request({ url: '/system/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', node: process.versions.node });
  });

  it.each([
    ['缺少令牌', {}],
    ['令牌错误', { authorization: `Bearer ${'x'.repeat(64)}` }],
  ])('%s时返回 401 UNAUTHORIZED', async (_name, headers) => {
    const res = await t.app.server.inject({ url: `${API_PREFIX}/system/health`, headers });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid token' } });
  });

  it('普通接口不接受查询参数中的令牌', async () => {
    const res = await t.app.server.inject({ url: `${API_PREFIX}/system/health?token=${'t'.repeat(64)}` });
    expect(res.statusCode).toBe(401);
  });
});

describe('统一错误出口', () => {
  it('校验失败返回 400 VALIDATION_FAILED 且 details 含 zod issues', async () => {
    const res = await t.request({ method: 'POST', url: '/__test/echo', payload: { n: 'one' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { issues: [expect.objectContaining({ path: ['n'] })] } },
    });
  });

  it('请求体不是合法 JSON 时返回 400 VALIDATION_FAILED', async () => {
    const res = await t.request({
      method: 'POST',
      url: '/__test/echo',
      payload: '{',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });

  it('未知异常返回 500 INTERNAL_ERROR，不泄漏消息，日志记录堆栈', async () => {
    const res = await t.request({ url: '/__test/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    const logged = t.logs.find((l) => l.msg === 'unhandled error');
    expect(logged?.err?.message).toBe('kaboom');
    expect(logged?.err?.stack).toContain('http.int.test.ts');
  });

  it('不存在的 API 路由返回 404 NOT_FOUND', async () => {
    const res = await t.request({ url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });
});

describe('长耗时 MCP 工具超时与保活', () => {
  it('关闭 Node 默认 300s requestTimeout，避免提前截断长耗时 MCP 与 SSE 请求', () => {
    expect(t.app.server.server.requestTimeout).toBe(0);
  });

  it('携带 progressToken 的慢速工具调用按可控时钟推送进度心跳，结束后停止心跳并返回结果', async () => {
    const base = new URL(t.mcpUrl);
    const mcp = await connectMcp(`${base.origin}/mcp/__test_slow`, 'slow-token');
    try {
      const progresses: number[] = [];
      let nextProgressWaiter: (() => void) | undefined;
      const waitForProgress = (expectedCount: number) =>
        new Promise<void>((resolve) => {
          if (progresses.length >= expectedCount) {
            resolve();
            return;
          }
          nextProgressWaiter = () => {
            if (progresses.length >= expectedCount) {
              nextProgressWaiter = undefined;
              resolve();
            }
          };
        });

      const callPromise = mcp.callTool({ name: 'slow_op', arguments: {} }, undefined, {
        resetTimeoutOnProgress: true,
        onprogress: (p) => {
          progresses.push(p.progress);
          nextProgressWaiter?.();
        },
      });

      await slowToolStarted.promise;

      const firstProgress = waitForProgress(1);
      mcpClock.advance(MCP_PROGRESS_INTERVAL_MS);
      await firstProgress;

      const secondProgress = waitForProgress(2);
      mcpClock.advance(MCP_PROGRESS_INTERVAL_MS);
      await secondProgress;

      slowToolRelease.resolve();
      const result = await callPromise;
      expect(result.isError).not.toBe(true);
      expect(progresses).toEqual([1, 2]);
      const [first] = result.content as Array<{ type: 'text'; text: string }>;
      expect(JSON.parse(first?.text ?? '{}')).toEqual({ ok: true });

      // 工具结束后再推进时钟，不应再发送多余心跳
      mcpClock.advance(MCP_PROGRESS_INTERVAL_MS * 5);
      expect(progresses).toEqual([1, 2]);
    } finally {
      await mcp.close();
    }
  });
});
