import { createServer } from 'node:http';
import {
  capturePersonalEvidenceOp,
  closeUserTabOp,
  confirmAssistantCallOp,
  createConversationOp,
  listPersonalBrowserOp,
  listPersonalEvidenceOp,
  MCP_SESSION_ARG,
  navigatePersonalTabOp,
  openPersonalTabOp,
  PermissionMode,
  pickFrontendElementOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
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
        ? '<input type=password><button onclick="document.body.dataset.ok=1">筛选</button>'
        : `
      <title>订单排查</title><h1>订单列表</h1>
      <p>Authorization: Bearer fake-auth</p><p>Cookie: sid=fake-cookie; a=two</p>
      <input aria-label="订单号" value="fake-input"/>
      <button onclick="document.querySelector('h1').textContent='筛选完成'">筛选</button>
      <button onclick="document.querySelector('h1').textContent='已删除'">删除订单</button>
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
it('内置浏览器自带会话读写与操作权限，支持 browser_open、直接点击、写操作审批及人工接管交回', async () => {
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
    const clickByLabel = async (label: string) => {
      const result = await call();
      const { page } = z.object({ page: z.string() }).parse(result.body);
      expect(JSON.stringify(result.body)).not.toContain('fake-');
      const ref = new RegExp(`"${label}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(page)?.[1];
      expect(ref).toBeTruthy();
      return call('assistant_actBrowser', { action: { kind: 'click', ref } });
    };

    // 即使网站规则为空或默认只读，主会话仍可直接读取和操作内置浏览器，无需预先点击允许按钮。
    await t.call(updateSettingsOp, { 'browser.sites': [] });
    expect((await clickByLabel('筛选')).body).toMatchObject({ page: expect.stringContaining('筛选完成') });
    expect(await access()).toMatchObject({ conversationId: id, tabId, mode: 'control' });

    // 删除等写操作在默认 ask 档位下走确认卡；确认后在当前页面直接生效。
    const needsConfirm = await clickByLabel('删除订单');
    const confirmationId = z.object({ confirmation_id: z.string() }).parse(needsConfirm.body).confirmation_id;
    const confirmed = await t.call(confirmAssistantCallOp, { id: confirmationId, alwaysAllow: false });
    expect(confirmed.status).toBe(200);
    expect((await call()).body).toMatchObject({ page: expect.stringContaining('已删除') });

    // 切到全自动档位后，写操作无需人工确认卡即可直接执行。
    await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
    await navigate('/');
    expect((await clickByLabel('删除订单')).body).toMatchObject({ page: expect.stringContaining('已删除') });

    // 人工接管期间暂停 AI 读写与跳转；交回助手后恢复（即使期间发生跨站跳转）。
    const control = await access();
    if (!control) throw new Error('Missing grant');
    const update = (action: 'take' | 'return' | 'revoke') =>
      t.call(setPersonalAccessOp, { tabId, change: { grantId: control.id, action } });
    expect((await update('take')).status).toBe(204);
    expect((await call()).isError).toBe(true);
    expect((await call('browser_open', { url: `${origin}/next` })).isError).toBe(true);
    await navigate('/redirect');
    expect((await update('return')).status).toBe(204);
    expect((await call()).isError).toBe(false);

    // 关闭所有已有页签后，browser_open 自动新建内置浏览器页签并加载目标网址。
    await t.call(closeUserTabOp, { tabId });
    expect(await access()).toBeNull();
    expect((await call()).isError).toBe(true);
    const opened = await call('browser_open', { url: `${origin}/` });
    expect(opened.isError).toBe(false);
    expect(opened.body).toMatchObject({ page: expect.stringContaining('订单列表'), url: `${origin}/` });
    const newTabId = z.object({ tabId: z.string() }).parse(opened.body).tabId;
    expect(await access()).toMatchObject({ conversationId: id, tabId: newTabId, mode: 'read' });
    expect((await clickByLabel('筛选')).body).toMatchObject({ page: expect.stringContaining('筛选完成') });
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
it('含密码框的页面仍允许读取和非敏感按钮点击，但禁止直接向密码框输入', async () => {
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const { id } = (await t.call(createConversationOp, {})).body;
    await t.call(sendAssistantMessageOp, { id, text: '读取含密码框页面', context: { page: 'home', params: {} } });
    await t.fake.settled();
    const session = t.fake.sessions.at(-1);
    if (!session) throw new Error('Missing session');
    const call = (name: string, args: Record<string, unknown> = {}) =>
      callTool(mcp, name, { ...args, [MCP_SESSION_ARG]: session.id });

    await navigate('/account');
    const read = await call('browser_read');
    expect(read.isError).toBe(false);
    const { page } = z.object({ page: z.string() }).parse(read.body);
    const pwdRef = /textbox[^\n]*\[ref=(e\d+)\]/.exec(page)?.[1];
    expect(pwdRef).toBeTruthy();
    const typed = await call('assistant_actBrowser', {
      action: { kind: 'type', ref: pwdRef, text: 'secret', clear: true },
    });
    expect(typed.isError).toBe(true);
    expect(typed.body).toMatchObject({ code: 'BROWSER_LOGIN_REQUIRED' });
  } finally {
    await mcp.close();
  }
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
it('人工接管跨会话拦截读写跳页，跨会话 browser_open 返回的 ref 可直接操作', async () => {
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const startSession = async (text: string) => {
      const { id } = (await t.call(createConversationOp, {})).body;
      await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
      await t.fake.settled();
      const session = t.fake.sessions.at(-1);
      if (!session) throw new Error('Missing session');
      return {
        id,
        call: (name: string, args: Record<string, unknown> = {}) =>
          callTool(mcp, name, { ...args, [MCP_SESSION_ARG]: session.id }),
      };
    };
    const first = await startSession('会话 A 操作浏览器');
    const second = await startSession('会话 B 访问浏览器');

    // 会话 A 读页并点击进入控制态。
    const firstRead = await first.call('browser_read');
    expect(firstRead.isError).toBe(false);
    const firstPage = z.object({ page: z.string() }).parse(firstRead.body).page;
    const firstFilterRef = /button "筛选" \[ref=(e\d+)\]/.exec(firstPage)?.[1];
    expect(firstFilterRef).toBeTruthy();
    expect((await first.call('assistant_actBrowser', { action: { kind: 'click', ref: firstFilterRef } })).isError).toBe(
      false,
    );

    // 用户在会话 A 上点击「我来接管」后，会话 B 的 browser_open / browser_read / assistant_actBrowser 均被拒绝。
    const grant = (await t.call(listPersonalBrowserOp, {})).body.access;
    if (!grant) throw new Error('Missing grant');
    expect((await t.call(setPersonalAccessOp, { tabId, change: { grantId: grant.id, action: 'take' } })).status).toBe(
      204,
    );
    expect((await second.call('browser_open', { url: `${origin}/next` })).isError).toBe(true);
    expect((await second.call('browser_read')).isError).toBe(true);
    expect(
      (await second.call('assistant_actBrowser', { action: { kind: 'click', ref: firstFilterRef } })).isError,
    ).toBe(true);
    expect((await t.call(listPersonalBrowserOp, {})).body.access).toMatchObject({
      conversationId: first.id,
      tabId,
      mode: 'manual',
    });
    expect((await t.call(listPersonalBrowserOp, {})).body.tabs.find((item) => item.tabId === tabId)?.url).toBe(
      `${origin}/`,
    );

    // 交回助手后，会话 B 调用 browser_open 复用页签，返回的 ref 可直接用于首次点击（不触发 BROWSER_REF_STALE）。
    expect((await t.call(setPersonalAccessOp, { tabId, change: { grantId: grant.id, action: 'return' } })).status).toBe(
      204,
    );
    const reopened = await second.call('browser_open', { url: `${origin}/` });
    expect(reopened.isError).toBe(false);
    const secondPage = z.object({ page: z.string() }).parse(reopened.body).page;
    const secondFilterRef = /button "筛选" \[ref=(e\d+)\]/.exec(secondPage)?.[1];
    expect(secondFilterRef).toBeTruthy();
    const acted = await second.call('assistant_actBrowser', { action: { kind: 'click', ref: secondFilterRef } });
    expect(acted.isError).toBe(false);
    expect(acted.body).toMatchObject({ page: expect.stringContaining('筛选完成') });
  } finally {
    await mcp.close();
  }
});
