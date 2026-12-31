import { DEFAULT_OPENCODE_CONNECTION, OPENCODE_VERSION, OpencodeIssue, OpencodeMode, RuntimeStatus } from '@aw/shared';
import { expect, it } from 'vitest';
import { detectLocal } from './opencode.external.ts';

const defaults = { ...DEFAULT_OPENCODE_CONNECTION, hasPassword: false };
const target = (settings = defaults) => ({
  preferences: { get: () => settings, password: async () => (settings.hasPassword ? 'test-only' : undefined) },
  plugin: { issue: () => undefined },
});

it('优先复用在默认端口拒绝连接且没有密码时才转到独立启动，指定服务不会静默切换', async () => {
  const refused = async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  };
  expect(await detectLocal(target(), refused)).toBeUndefined();
  for (const change of [{ port: 5100 }, { hasPassword: true }, { mode: OpencodeMode.External }]) {
    expect(await detectLocal(target({ ...defaults, ...change }), refused)).toMatchObject({
      issue: OpencodeIssue.Offline,
    });
  }
  expect(
    await detectLocal(target({ ...defaults, mode: OpencodeMode.Managed }), async () =>
      Response.json({ healthy: true, version: OPENCODE_VERSION }),
    ),
  ).toBeUndefined();
});

it('服务鉴权失败、端口被其他服务占用或版本不符时保留故障原因，不另启进程', async () => {
  for (const [response, issue] of [
    [new Response(null, { status: 401 }), OpencodeIssue.Unauthorized],
    [new Response('not opencode'), OpencodeIssue.InvalidServer],
    [Response.json({ healthy: false, version: OPENCODE_VERSION }), OpencodeIssue.InvalidServer],
  ] as const) {
    expect(await detectLocal(target(), async () => response)).toMatchObject({ external: true, issue });
  }
  expect(await detectLocal(target(), async () => Response.json({ healthy: true, version: '1.0.0' }))).toMatchObject({
    external: true,
    status: RuntimeStatus.VersionMismatch,
    version: '1.0.0',
  });
});

it('只对配置的回环地址发起健康检查，拒绝重定向，检测结果不含凭据', async () => {
  const requests: Request[] = [];
  const result = await detectLocal(target({ ...defaults, port: 5200, hasPassword: true }), async (url, init) => {
    requests.push(new Request(url, init));
    return Response.json({ healthy: true, version: OPENCODE_VERSION });
  });
  expect(requests.map((r) => [r.url, r.redirect, r.headers.get('Authorization')])).toEqual([
    ['http://127.0.0.1:5200/global/health', 'error', `Basic ${Buffer.from('opencode:test-only').toString('base64')}`],
  ]);
  expect(result).toEqual({
    status: RuntimeStatus.Stopped,
    external: true,
    path: 'http://127.0.0.1:5200',
    version: OPENCODE_VERSION,
  });
});
