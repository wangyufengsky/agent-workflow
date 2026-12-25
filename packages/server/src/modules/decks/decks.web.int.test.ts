import { createServer, type Server, type ServerResponse } from 'node:http';
import {
  AssistantPage,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckFromConversationOp,
  createDeckOp,
  deleteConversationOp,
  ErrorCode,
  listConfirmationsOp,
  listDecksOp,
  releaseDevelopmentWorkspaceOp,
  ServerEventType,
  SlideLayout,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createChromiumHost } from '../../../test/helpers/browser.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { isolatedWorkspace } from '../../../test/helpers/specialist-workspace.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let server: Server;
let origin: string;
let host: ReturnType<typeof createChromiumHost>;
let t: TestApp;
const requests: string[] = [];
let pendingArticle: PromiseWithResolvers<ServerResponse>;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/delayed') return pendingArticle.resolve(res);
    const pages: Record<string, string> = {
      '/article': '<title>发布说明</title><h1>发布步骤</h1><p>先检查，再发布。</p><img src="/gone.png" alt="">',
      '/login': '<title>登录</title><input type="password" aria-label="密码">',
    };
    const body = pages[req.url ?? ''];
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body ?? 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
beforeEach(async () => {
  requests.length = 0;
  pendingArticle = Promise.withResolvers<ServerResponse>();
  host = createChromiumHost();
  t = await createTestApp({ browserHost: host });
  // 任务可以操作这个网站，PPT 资料仍只按只读打开。
  await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] });
});
afterEach(async () => {
  await t.close();
  await host.close();
});

const OUTLINE = {
  title: '发布说明',
  understanding: { audience: '团队同事', duration: '约 5 分钟', assumptions: [] },
  slides: [{ layout: SlideLayout.Cover, title: '发布说明', points: ['发布步骤'] }],
};

it('网页资料按网站规则只读打开一次，正文快照写入首条消息', async () => {
  t.fake.enqueue(script().callTool('submit_outline', OUTLINE), { agent: 'aw-slides' });
  const res = await t.call(createDeckOp, {
    brief: '把发布说明做成 PPT',
    materials: [{ kind: 'web', url: `${origin}/article` }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await t.fake.settled();
  expect(res.body).toMatchObject({
    project: null,
    materials: [{ kind: 'web', refId: `${origin}/article`, title: '发布说明' }],
  });
  const writer = t.fake.sessions.find((s) => s.agent === 'aw-slides');
  const first = t.fake.prompts.find((p) => p.sessionId === writer?.id)?.text ?? '';
  expect(first).toContain('<material index="1" kind="web" title="发布说明">');
  expect(first).toContain(`URL: ${origin}/article`);
  expect(first).toContain('先检查，再发布。');
  expect(requests.filter((r) => r === 'GET /article')).toHaveLength(1);
  expect(requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
});

it('不允许的地址、要登录与出错的网页报对应错误，不建 PPT', async () => {
  const create = (url: string) =>
    t.call(createDeckOp, { brief: '做成 PPT', materials: [{ kind: 'web', url }] }).then((r) => r.body);
  expect(await create(origin.replace('127.0.0.1', 'localhost'))).toMatchObject({
    error: { code: ErrorCode.BrowserSiteNotAllowed },
  });
  expect(await create(`${origin}/login`)).toMatchObject({ error: { code: ErrorCode.BrowserLoginRequired } });
  // 页面本身 404 时不能把错误页当资料；资料页里的图片 404 不影响（上一个用例）。
  expect(await create(`${origin}/removed`)).toMatchObject({
    error: { code: ErrorCode.BrowserReadFailed, details: { status: 404 } },
  });
  expect((await t.call(listDecksOp, {})).body.items).toEqual([]);
  expect(t.fake.sessions).toEqual([]);
});

it.each(['用户表单', '模型确认'])('%s 等待网页材料期间删除来源，拒绝创建且不遗留文稿或生成会话', async (entry) => {
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  const deck = { brief: '发布汇报', materials: [{ kind: 'web' as const, url: `${origin}/delayed` }] };
  async function confirm() {
    t.fake.enqueue(script().callDeferredTool('decks_create', deck).text('等待确认'));
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    await t.call(sendAssistantMessageOp, {
      id,
      text: '帮我制作发布汇报',
      context: { page: AssistantPage.Home, params: {} },
    });
    await idle;
    const [pending] = (await t.call(listConfirmationsOp, { id })).body.items;
    if (!pending) throw new Error('Missing confirmation');
    return t.call(confirmAssistantCallOp, { id: pending.id });
  }
  const creating = entry === '用户表单' ? t.call(createDeckFromConversationOp, { source: { id }, deck }) : confirm();
  const article = await pendingArticle.promise;
  const deletion = await t.call(deleteConversationOp, { id });
  article.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  article.end('<title>资料</title><h1>资料内容</h1><p>测试文档正文。</p>');
  expect(deletion.status).toBe(204);
  const response = await creating;
  expect((await t.call(listDecksOp, {})).body.items).toEqual([]);
  expect(t.fake.sessions.filter((s) => s.agent === 'aw-slides')).toEqual([]);
  const error = { code: ErrorCode.AssistantConversationNotFound };
  if (entry === '用户表单') expect(response).toMatchObject({ status: 404, body: { error } });
  else expect(response).toMatchObject({ status: 200, body: { result: { ok: false, error } } });
});

it('等待网页资料期间释放代码工作区，提交文稿前重新检查且不遗留生成会话', async () => {
  const { project } = await addProject(t);
  const workspace = await isolatedWorkspace(t, project.id);
  const creating = t.call(createDeckOp, {
    brief: '介绍项目',
    projectId: project.id,
    workspaceId: workspace.id,
    materials: [{ kind: 'web', url: `${origin}/delayed` }],
  });
  const article = await pendingArticle.promise;
  const release = await t.call(releaseDevelopmentWorkspaceOp, { id: workspace.id });
  article.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  article.end('<title>资料</title><h1>资料内容</h1><p>测试文档正文。</p>');
  expect(release.status).toBe(204);
  expect((await creating).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect((await t.call(listDecksOp, {})).body.items).toEqual([]);
  expect(t.fake.sessions).toHaveLength(0);
});
