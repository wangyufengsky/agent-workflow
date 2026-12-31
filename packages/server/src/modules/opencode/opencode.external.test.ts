import {
  DEFAULT_OPENCODE_CONNECTION,
  OPENCODE_VERSION,
  type OpencodeConnectionInfo,
  OpencodeIssue,
  OpencodeMode,
  RuntimeStatus,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { detectLocal } from './opencode.external.ts';

const defaults: OpencodeConnectionInfo = {
  ...DEFAULT_OPENCODE_CONNECTION,
  hasPassword: false,
  allowDefaultPassword: true,
};
const target = (settings = defaults) => ({
  preferences: {
    get: () => settings,
    password: async () => (settings.hasPassword ? 'test-only' : undefined),
    rejectDefaultPassword() {
      settings = { ...settings, allowDefaultPassword: undefined };
    },
  },
  plugin: { issue: () => undefined },
});

const challenge = () =>
  new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Secure Area"' } });
const healthy = () => Response.json({ healthy: true, version: OPENCODE_VERSION });

it('默认本机服务要求 Basic 认证后使用预设，免密服务、其他认证方式和拒绝访问均不发送密码', async () => {
  for (const [response, issue] of [
    [healthy(), undefined],
    [new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }), OpencodeIssue.Unauthorized],
    [new Response(null, { status: 403 }), OpencodeIssue.Unauthorized],
  ] as const) {
    const auth: (string | null)[] = [];
    const result = await detectLocal(target(), async (url, init) => {
      auth.push(new Request(url, init).headers.get('Authorization'));
      return response;
    });
    expect(auth).toEqual([null]);
    expect(result?.issue).toBe(issue);
  }
  const requests: Request[] = [];
  const result = await detectLocal(target(), async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    return request.headers.has('Authorization') ? healthy() : challenge();
  });
  const url = 'http://127.0.0.1:4096/global/health';
  const encoded = Buffer.from('opencode:123456').toString('base64');
  expect(requests.map((r) => [r.url, r.redirect, r.headers.get('Authorization')])).toEqual([
    [url, 'error', null],
    [url, 'error', `Basic ${encoded}`],
  ]);
  expect(result).toMatchObject({ status: RuntimeStatus.Stopped, version: OPENCODE_VERSION });
  expect(JSON.stringify(result)).not.toContain(encoded);
});

it('预设被拒后只等用户重输，已保存的密码被拒也不换用预设', async () => {
  const deps = target();
  const auth: (string | null)[] = [];
  const denied: typeof fetch = async (url, init) => {
    auth.push(new Request(url, init).headers.get('Authorization'));
    return challenge();
  };
  for (const input of [deps, deps, target({ ...defaults, hasPassword: true })]) {
    expect(await detectLocal(input, denied)).toMatchObject({ issue: OpencodeIssue.Unauthorized });
  }
  expect(auth).toEqual([
    null,
    `Basic ${Buffer.from('opencode:123456').toString('base64')}`,
    null,
    `Basic ${Buffer.from('opencode:test-only').toString('base64')}`,
  ]);
});

it('其他本机端口、用户名或关闭预设后不会发送默认密码', async () => {
  for (const change of [{ port: 5200 }, { username: 'custom' }, { allowDefaultPassword: undefined }]) {
    const auth: (string | null)[] = [];
    const result = await detectLocal(target({ ...defaults, ...change }), async (url, init) => {
      auth.push(new Request(url, init).headers.get('Authorization'));
      return challenge();
    });
    expect(result?.issue).toBe(OpencodeIssue.Unauthorized);
    expect(auth).toEqual([null]);
  }
});

it('等待认证期间停用预设不再发送，认证途中服务退出时不另起进程', async () => {
  const deps = target();
  const auth: (string | null)[] = [];
  const changed = await detectLocal(deps, async (url, init) => {
    auth.push(new Request(url, init).headers.get('Authorization'));
    deps.preferences.rejectDefaultPassword();
    return challenge();
  });
  expect(auth).toEqual([null]);
  expect(changed?.issue).toBe(OpencodeIssue.Disconnected);
  const stopped = await detectLocal(target(), async (url, init) => {
    if (!new Request(url, init).headers.has('Authorization')) return challenge();
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  });
  expect(stopped?.issue).toBe(OpencodeIssue.Offline);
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
