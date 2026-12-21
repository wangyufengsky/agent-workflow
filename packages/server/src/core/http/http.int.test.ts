import { API_PREFIX } from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { parseInput } from './errors.ts';
import { registerMcpEndpoint } from './mcp-endpoint.ts';

let t: TestApp;
beforeEach(async () => {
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
        progressIntervalMs: 40,
        tools: {
          list: () => [
            {
              name: 'slow_op',
              description: 'slow test tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          async call(_name, _args, signal) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 260);
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(new Error('aborted'));
                },
                { once: true },
              );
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

  it('携带 progressToken 的慢速工具调用定期推送进度心跳，配合 resetTimeoutOnProgress 保活成功返回', async () => {
    const base = new URL(t.mcpUrl);
    const mcp = await connectMcp(`${base.origin}/mcp/__test_slow`, 'slow-token');
    try {
      let progressCount = 0;
      const result = await mcp.callTool({ name: 'slow_op', arguments: {} }, undefined, {
        timeout: 150,
        resetTimeoutOnProgress: true,
        onprogress: () => {
          progressCount += 1;
        },
      });
      expect(result.isError).not.toBe(true);
      expect(progressCount).toBeGreaterThanOrEqual(2);
      const [first] = result.content as Array<{ type: 'text'; text: string }>;
      expect(JSON.parse(first?.text ?? '{}')).toEqual({ ok: true });
    } finally {
      await mcp.close();
    }
  });
});
