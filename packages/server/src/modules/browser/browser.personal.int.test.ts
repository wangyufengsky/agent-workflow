import { createServer } from 'node:http';
import {
  API_PREFIX,
  bindAssistantPreviewOp,
  bookmarkPersonalPageOp,
  clearPersonalHistoryOp,
  closeUserTabOp,
  createConversationOp,
  ErrorCode,
  listPersonalBrowserOp,
  listPersonalPagesOp,
  navigatePersonalTabOp,
  openPersonalTabOp,
  readWebsiteOp,
  ServerEventType,
  snapshotPersonalTabOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createChromiumHost } from './host.chromium.ts';

let t: TestApp;
let host: ReturnType<typeof createChromiumHost>;

beforeEach(async () => {
  host = createChromiumHost();
  t = await createTestApp({ browserHost: host });
});

afterEach(async () => {
  await t.close();
  await host.close();
});

async function visit(url: string, existingTabId?: string) {
  const tabId = existingTabId ?? (await t.call(openPersonalTabOp, {})).body.tabId;
  const loaded = waitForEvent(t.app.events, ServerEventType.PersonalBrowserUpdated);
  expect((await t.call(navigatePersonalTabOp, { tabId, url })).status).toBe(204);
  await loaded;
  return tabId;
}

it('无任务个人标签之间共享登录，AI 网站规则读不到个人登录，快照不带表单值或地址参数', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/start') res.setHeader('set-cookie', 'private=mine; Path=/; HttpOnly');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<title>个人标签</title><h1>${req.headers.cookie === 'private=mine' ? '仅本人可见' : '访客'}</h1>${req.url?.includes('?token=') ? '<input type=password value="fake-password">' : ''}`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const origin = `http://127.0.0.1:${address.port}`;
    await visit(`${origin}/start`);
    const tabId = await visit(`${origin}/docs?token=fake-secret&section=1`);
    const state = (await t.call(listPersonalBrowserOp, {})).body;
    expect(state.tabs.map((tab) => tab.url)).toEqual([`${origin}/start`, `${origin}/docs?token=fake-secret&section=1`]);
    expect((await t.call(snapshotPersonalTabOp, { tabId, selection: false })).body).toEqual({
      url: `${origin}/docs`,
      title: '个人标签',
      text: '仅本人可见',
      truncated: false,
    });
    expect(JSON.stringify(t.logs)).not.toContain('fake-secret');
    await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'read' }] });
    expect((await t.call(readWebsiteOp, { url: `${origin}/docs` })).body.page).toContain('访客');
    expect((await t.call(bookmarkPersonalPageOp, { action: { kind: 'add', tabId } })).status).toBe(204);
    const history = async () => (await t.call(listPersonalPagesOp, { list: 'history' })).body.items;
    expect(await history()).toHaveLength(2);
    expect(await history()).toContainEqual(expect.objectContaining({ url: `${origin}/docs?section=1` }));
    expect((await t.call(clearPersonalHistoryOp, {})).status).toBe(204);
    expect(await history()).toEqual([]);
    await t.close();
    t = await createTestApp({ dataDir: t.dataDir, browserHost: host });
    expect((await t.call(listPersonalBrowserOp, {})).body.tabs).toEqual([]);
    const bookmarks = (await t.call(listPersonalPagesOp, { list: 'bookmarks' })).body.items;
    expect(bookmarks).toMatchObject([{ url: `${origin}/docs?section=1`, title: '个人标签' }]);
    await t.call(bookmarkPersonalPageOp, { action: { kind: 'remove', url: `${origin}/docs?section=1` } });
    expect((await t.call(listPersonalPagesOp, { list: 'bookmarks' })).body.items).toEqual([]);
  } finally {
    server.close();
  }
});

it('回跳、签名地址只留在实时标签，历史、收藏和快照标题去除凭据并保留搜索和片段路由', async () => {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(
      '<script>document.title = "来自 " + location.host + location.pathname + location.search + location.hash</script><p>内容</p>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const domain = `127.0.0.1:${address.port}`;
    const { tabId } = (await t.call(openPersonalTabOp, {})).body;
    for (const [live, saved] of [
      ['/return?code=fake-login&state=abc&lang=zh', '/return?lang=zh'],
      ['/signed?sig=fake-sig&q=signature#/docs', '/signed?q=signature#/docs'],
      ['/app#/return?access_token=fake-key&state=abc&q=token', '/app#/return?q=token'],
      ['/search?q=login&state=open#/docs?section=2', '/search?q=login&state=open#/docs?section=2'],
    ]) {
      const url = `http://${domain}${live}`;
      await visit(url, tabId);
      expect((await t.call(listPersonalBrowserOp, {})).body.tabs).toContainEqual(
        expect.objectContaining({ tabId, url, title: `来自 ${domain}${live}` }),
      );
      expect((await t.call(bookmarkPersonalPageOp, { action: { kind: 'add', tabId } })).status).toBe(204);
      const title = `来自 ${domain}${saved}`;
      for (const list of ['history', 'bookmarks'] as const) {
        expect
          .soft((await t.call(listPersonalPagesOp, { list })).body.items)
          .toContainEqual(expect.objectContaining({ title, url: `http://${domain}${saved}` }));
      }
      expect.soft((await t.call(snapshotPersonalTabOp, { tabId, selection: false })).body.title).toBe(title);
    }
    expect((await t.call(closeUserTabOp, { tabId })).status).toBe(204);
  } finally {
    server.close();
  }
});

it('个人分区访问工作台接口不继承应用凭据，即使网站规则允许该站点', async () => {
  expect(
    (await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] })).status,
  ).toBe(200);
  const tabId = await visit(`http://127.0.0.1:${t.port}${API_PREFIX}/browser/personal`);
  const snapshot = (await t.call(snapshotPersonalTabOp, { tabId, selection: false })).body;
  expect(snapshot.text).toContain('UNAUTHORIZED');
  expect(snapshot.text).not.toContain(tabId);
  const { id } = (await t.call(createConversationOp, {})).body;
  expect((await t.call(bindAssistantPreviewOp, { id, preview: { taskId: 'another', tabId } })).body).toMatchObject({
    error: { code: ErrorCode.BrowserNotOpen },
  });
  expect((await t.call(closeUserTabOp, { tabId })).status).toBe(204);
});

it('拒绝非网页协议、带账户密码的地址、非个人页及已关闭的页面', async () => {
  const { tabId } = (await t.call(openPersonalTabOp, {})).body;
  for (const url of [
    'file:///tmp/demo',
    'javascript:void(0)',
    'http://me:secret@localhost/',
    'http:////me:secret@localhost/',
  ]) {
    expect((await t.call(navigatePersonalTabOp, { tabId, url })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
  }
  await t.call(closeUserTabOp, { tabId });
  expect((await t.call(listPersonalBrowserOp, {})).body.tabs).toEqual([]);
  for (const id of [tabId, 'login:another']) {
    expect((await t.call(snapshotPersonalTabOp, { tabId: id, selection: true })).body).toMatchObject({
      error: { code: ErrorCode.BrowserNotOpen },
    });
  }
});
