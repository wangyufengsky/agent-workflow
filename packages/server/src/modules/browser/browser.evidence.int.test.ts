import { createServer } from 'node:http';
import {
  capturePersonalEvidenceOp,
  closeUserTabOp,
  createConversationOp,
  listPersonalBrowserOp,
  listPersonalEvidenceOp,
  MCP_SESSION_ARG,
  navigatePersonalTabOp,
  openPersonalTabOp,
  pickFrontendElementOp,
  ServerEventType,
  sendAssistantMessageOp,
  setPersonalAccessOp,
  snapshotPersonalTabOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { createChromiumHost } from './host.chromium.ts';

let t: TestApp;
let host: ReturnType<typeof createChromiumHost>;
let server: ReturnType<typeof createServer>;
let origin: string;
let tabId: string;
beforeEach(async () => {
  host = createChromiumHost();
  t = await createTestApp({ browserHost: host });
  server = createServer((req, res) => {
    if (req.url?.startsWith('/api/orders')) {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          payload: { password: 'fake-nested', value: 'known' },
          token: 'fake-response-token',
          error: 'timeout',
          password: 'fake-password',
        }),
      );
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${origin.replace('127.0.0.1', 'localhost')}/foreign` });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      req.url === '/account'
        ? '<input type=password>'
        : `
      <title>订单排查</title><h1>订单列表</h1>
      <p>Authorization: Bearer fake-auth</p><p>Cookie: sid=fake-cookie; a=two</p>
      <input aria-label="订单号" value="fake-input"/>
      <button onclick="document.querySelector('h1').textContent='筛选完成'">筛选</button>
      <script>
      console.log('订单查询');
      console.error('Authorization: Bearer fake-console');
      fetch('/api/orders?token=fake-url&order=2',{method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer fake-header'},
        body:JSON.stringify({order:2,access_token:'fake-request'})}).then(r=>r.text());
      </script>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP server');
  origin = `http://127.0.0.1:${address.port}`;
  tabId = (await t.call(openPersonalTabOp, {})).body.tabId;
  await navigate('/');
});
afterEach(async () => {
  server.close();
  await t.close();
  await host.close();
});
async function navigate(path: string) {
  const loaded = waitForEvent(t.app.events, ServerEventType.PersonalBrowserUpdated);
  expect((await t.call(navigatePersonalTabOp, { tabId, url: origin + path })).status).toBe(204);
  await loaded;
  const expected = path === '/redirect' ? `${origin.replace('127.0.0.1', 'localhost')}/foreign` : origin + path;
  await expect
    .poll(async () => (await t.call(listPersonalBrowserOp, {})).body.tabs.find((t) => t.tabId === tabId)?.url)
    .toBe(expected);
}
it('个人页面文字快照排除可见的凭据', async () => {
  const { body } = await t.call(snapshotPersonalTabOp, { tabId, selection: false });
  expect(body.text).toContain('订单列表');
  expect(body.text).not.toContain('fake-');
});
const evidence = async () => (await t.call(listPersonalEvidenceOp, { tabId })).body;
const access = async () => (await t.call(listPersonalBrowserOp, {})).body.access;
it('按选择导出实际视口、Console、失败请求及请求和响应片段，旧文档不能重取', async () => {
  await expect
    .poll(async () => (await evidence()).requests.find((r) => r.status === 502 && r.duration !== null)?.hasResponse)
    .toBe(true);
  const page = await evidence();
  const entry = page.requests.find((r) => r.status === 502);
  if (!entry) throw new Error('Missing request');
  expect(entry).toMatchObject({ method: 'POST', url: `${origin}/api/orders?order=2`, duration: expect.any(Number) });
  expect(JSON.stringify(page)).not.toContain('fake-');
  const selection = {
    tabId,
    documentId: page.documentId,
    consoleIds: page.console.filter((c) => c.level === 'error').map((c) => c.id),
    requests: [{ id: entry.id }],
  };
  const basic = await t.call(capturePersonalEvidenceOp, selection);
  expect(basic.body.requests).toEqual([entry]);
  expect(basic.body.console).toHaveLength(1);
  expect(basic.body.image).toBeUndefined();
  const preview = await t.call(capturePersonalEvidenceOp, {
    ...selection,
    screenshot: true,
    text: 'page',
    requests: [{ id: entry.id, request: true, response: true }],
  });
  expect(preview.body.requests[0]?.response).toContain('timeout');
  expect(preview.body.requests[0]?.response).toContain('known');
  expect(preview.body.requests[0]?.request).toContain('order');
  expect(preview.body.image).toMatch(/^\/9j/);
  expect(JSON.stringify(preview.body)).not.toContain('fake-');
  await navigate('/next');
  expect((await t.call(capturePersonalEvidenceOp, selection)).status).toBe(409);
});
it('持续访问按实际站点与会话校验，接管、撤销、登录、跨站跳转和关闭立即失效', async () => {
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    async function conversation() {
      const { id } = (await t.call(createConversationOp, {})).body;
      await t.call(sendAssistantMessageOp, { id, text: '读取网页', context: { page: 'home', params: {} } });
      await t.fake.settled();
      const session = t.fake.sessions.at(-1);
      if (!session) throw new Error('Missing session');
      return {
        id,
        call: (name = 'browser_read', args: Record<string, unknown> = {}) =>
          callTool(mcp, name, { ...args, [MCP_SESSION_ARG]: session.id }),
      };
    }
    const { id, call } = await conversation();
    const other = await conversation();
    const grant = async (action: 'control' | 'read') =>
      (
        await t.call(setPersonalAccessOp, {
          tabId,
          change: { conversationId: id, documentId: (await evidence()).documentId, action },
        })
      ).status;
    const click = async () => {
      const result = await call();
      const { page } = z.object({ page: z.string() }).parse(result.body);
      expect(JSON.stringify(result.body)).not.toContain('fake-');
      const ref = /"筛选"[^\n]*\[ref=(e\d+)\]/.exec(page)?.[1];
      expect(ref).toBeTruthy();
      return call('assistant_actBrowser', { action: { kind: 'click', ref } });
    };
    await t.call(updateSettingsOp, { 'browser.sites': [] });
    expect(await grant('read')).toBe(403);
    await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'read' }] });
    expect(await grant('control')).toBe(403);
    expect(await grant('read')).toBe(204);
    expect((await other.call()).isError).toBe(true);
    expect((await click()).isError).toBe(true);
    await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] });
    expect(await grant('control')).toBe(204);
    expect((await click()).body).toMatchObject({ page: expect.stringContaining('筛选完成') });
    const control = await access();
    if (!control) throw new Error('Missing grant');
    const update = (action: 'take' | 'return' | 'revoke') =>
      t.call(setPersonalAccessOp, { tabId, change: { grantId: control.id, action } });
    expect((await update('take')).status).toBe(204);
    expect((await call()).isError).toBe(true);
    expect((await update('return')).status).toBe(204);
    expect((await call()).body).toMatchObject({ page: expect.stringContaining('筛选完成') });
    expect((await update('revoke')).status).toBe(204);
    expect((await call()).isError).toBe(true);
    for (const path of ['/account', '/redirect']) {
      expect(await grant('read')).toBe(204);
      await navigate(path);
      await expect.poll(access).toBeNull();
      expect((await call()).isError).toBe(true);
      await navigate('/');
    }
    expect(await grant('read')).toBe(204);
    await t.call(closeUserTabOp, { tabId });
    expect(await access()).toBeNull();
    expect((await call()).isError).toBe(true);
  } finally {
    await mcp.close();
  }
});

it('网页更新使刚才选择的元素失效，用户重新点选前不能拿到旧证据', async () => {
  const pending = t.call(pickFrontendElementOp, { tabId, requestId: crypto.randomUUID() });
  await expect
    .poll(async () => (await t.call(listPersonalBrowserOp, {})).body.tabs.find((item) => item.tabId === tabId)?.picking)
    .toBe(true);
  const point = await host.request({
    kind: 'cdp',
    tabId,
    method: 'Runtime.evaluate',
    params: {
      expression: `(()=>{const r=document.querySelector('button').getBoundingClientRect();return {x:Math.round(r.left+5),y:Math.round(r.top+5)}})()`,
      returnByValue: true,
    },
  });
  const { x, y } = z.object({ result: z.object({ value: z.object({ x: z.number(), y: z.number() }) }) }).parse(point)
    .result.value;
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await host.request({
      kind: 'cdp',
      tabId,
      method: 'Input.dispatchMouseEvent',
      params: { type, x, y, button: 'left', clickCount: 1 },
    });
  }
  const { element } = (await pending).body;
  if (!element) throw new Error('Expected selected element');
  const input = {
    tabId,
    documentId: (await evidence()).documentId,
    elementId: element.id,
    requests: [],
    consoleIds: [],
  };
  expect((await t.call(capturePersonalEvidenceOp, input)).body.element?.label).toBe('筛选');
  await host.request({
    kind: 'cdp',
    tabId,
    method: 'Runtime.evaluate',
    params: { expression: "document.querySelector('button').remove()" },
  });
  expect((await t.call(capturePersonalEvidenceOp, input)).status).toBe(409);
});
it('同一页面切换对话、出现动态密码框、缩小站点允许范围都使旧授权失效', async () => {
  const first = (await t.call(createConversationOp, {})).body.id;
  const second = (await t.call(createConversationOp, {})).body.id;
  const grant = async (conversationId: string) =>
    t.call(setPersonalAccessOp, {
      tabId,
      change: { documentId: (await evidence()).documentId, conversationId, action: 'read' },
    });
  expect((await grant(first)).status).toBe(204);
  const before = await access();
  expect((await grant(second)).status).toBe(204);
  await expect(t.app.services.browser.readPreview(first)).rejects.toThrow();
  if (!before) throw new Error('Expected read grant');
  expect((await t.call(setPersonalAccessOp, { tabId, change: { grantId: before.id, action: 'revoke' } })).status).toBe(
    409,
  );
  expect((await access())?.conversationId).toBe(second);
  await host.request({
    kind: 'cdp',
    tabId,
    method: 'Runtime.evaluate',
    params: { expression: "document.body.appendChild(document.createElement('input')).type='password'" },
  });
  await expect.poll(access).toBeNull();
  await navigate('/another');
  expect((await grant(first)).status).toBe(204);
  await t.call(updateSettingsOp, { 'browser.sites': [] });
  expect(await access()).toBeNull();
});

it('普通展示路径不因含 cas 字母而触发登录，单页应用跳转到登录路由会结束分享', async () => {
  await navigate('/showcase');
  const { id } = (await t.call(createConversationOp, {})).body;
  const result = await t.call(setPersonalAccessOp, {
    tabId,
    change: { documentId: (await evidence()).documentId, conversationId: id, action: 'read' },
  });
  expect(result.status).toBe(204);
  await host.request({
    kind: 'cdp',
    tabId,
    method: 'Runtime.evaluate',
    params: { expression: "history.pushState(null,'','#/login')" },
  });
  await expect.poll(access).toBeNull();
});
it('不把网页回显的客户端证书、表单口令、分隔符中的令牌放入静态附件', async () => {
  const text = [
    '-----BEGIN CERTIFICATE-----',
    'fake-cert',
    '-----END CERTIFICATE-----',
    'password=fake-form&name=retained',
    'access_token：fake-token',
  ].join('\n');
  await host.request({
    kind: 'cdp',
    tabId,
    method: 'Runtime.evaluate',
    params: { expression: `document.body.innerText=${JSON.stringify(text)}` },
  });
  const { body } = await t.call(snapshotPersonalTabOp, { tabId, selection: false });
  expect(body.text).toContain('retained');
  expect(body.text).not.toContain('fake-');
});
