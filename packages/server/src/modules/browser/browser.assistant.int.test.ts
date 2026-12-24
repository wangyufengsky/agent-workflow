import { createServer, type Server } from 'node:http';
import {
  bindAssistantPreviewOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  controlAssistantBrowserOp,
  createConversationOp,
  ErrorCode,
  getAssistantBrowserControlOp,
  getPreviewOp,
  handoffAssistantBrowserOp,
  listConfirmationsOp,
  openLoginTabOp,
  openUserTabOp,
  readWebsiteOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  startPreviewOp,
  updateProjectOp,
  updateSettingsOp,
  VIEWPORT_SIZES,
} from '@aw/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { describeTool, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, createTask, taskReaches } from '../../../test/helpers/tasks.ts';
import { systemClock } from '../../core/clock.ts';
import { createChromiumHost } from './host.chromium.ts';

let server: Server;
let origin: string;
let host: ReturnType<typeof createChromiumHost>;
let t: TestApp;
let mcp: Client;
let conversationId: string;
const writes: string[] = [];
const readHosts: string[] = [];
const pendingTimers = new Set<() => void>();

beforeAll(async () => {
  server = createServer((req, res) => {
    readHosts.push(req.headers.host ?? '');
    if (req.method !== 'GET') writes.push(`${req.method} ${req.url}`);
    if (req.url === '/shared-worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(`onconnect = ({ ports: [port] }) => {
        fetch('/worker-write', { method: 'POST' }).then(
          () => port.postMessage('written'), () => port.postMessage('blocked'));
      };`);
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${origin.replace('127.0.0.1', 'localhost')}/article` });
      res.end();
      return;
    }
    const pages: Record<string, string> = {
      '/shared-worker': `<h1>共享 Worker</h1><p id="result">等待</p><script>
        const worker = new SharedWorker('/shared-worker.js');
        worker.port.onmessage = ({ data }) => { result.textContent = data; };
        worker.onerror = () => { result.textContent = 'blocked'; };
      </script>`,
      '/article': '<title>项目说明</title><h1>发布步骤</h1><p>先检查，再发布。</p>',
      '/errors': '<title>错误页</title><script>console.error("页面错误")</script><script src="/missing.js"></script>',
      '/login': '<input type="password" aria-label="密码">',
      '/sign-in': '<p>登录完成</p>',
      '/account': `<title>账号资料</title><p>${req.headers.cookie === 'sid=logged-in' ? '欢迎回来' : '未登录'}</p>
        <script>
          fetch('/write', { method: 'POST' }).catch(() => {});
          new WebSocket('ws://' + location.host + '/socket');
        </script>`,
    };
    if (req.url === '/sign-in') res.setHeader('set-cookie', 'sid=logged-in; Path=/; HttpOnly');
    const body = pages[req.url ?? ''];
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body ?? 'not found');
  });
  server.on('upgrade', (req, socket) => {
    writes.push(`WebSocket ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
beforeEach(async () => {
  writes.length = 0;
  readHosts.length = 0;
  host = createChromiumHost();
  t = await createTestApp({
    browserHost: host,
    clock: {
      now: systemClock.now,
      schedule(ms, fn) {
        const fire = () => {
          pendingTimers.delete(fire);
          fn();
        };
        pendingTimers.add(fire);
        const cancel = systemClock.schedule(ms, fire);
        return () => {
          pendingTimers.delete(fire);
          cancel();
        };
      },
    },
  });
  await t.call(updateSettingsOp, { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] });
  mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  conversationId = (await t.call(createConversationOp, {})).body.id;
  await t.call(sendAssistantMessageOp, {
    id: conversationId,
    text: '读取网页',
    context: { page: 'home', params: {} },
  });
  await t.fake.settled();
});
afterEach(async () => {
  await mcp.close();
  await t.close();
  await host.close();
});

const call = (name: string, args: Record<string, unknown> = {}) => runDeferredTool(t, conversationId, name, args);

describe('助手网页文字与任务预览', () => {
  it('只暴露文字读取与预览管理，读网页直接返回文字与错误日志，不产生确认卡', async () => {
    const direct = (await mcp.listTools()).tools.map((tool) => tool.name);
    const names = t.app.assistantTools().map((tool) => tool.name);
    for (const name of ['browser_readUrl', 'previews_get', 'previews_start', 'previews_stop']) {
      expect(direct).not.toContain(name);
      await describeTool(t, conversationId, name);
    }
    expect(direct).not.toContain('previews_trial');
    expect(names).toEqual(
      expect.arrayContaining(['browser_readUrl', 'previews_get', 'previews_start', 'previews_stop']),
    );
    expect(names.filter((name) => name.startsWith('browser_')).sort()).toEqual([
      'browser_open',
      'browser_read',
      'browser_readUrl',
      'browser_screenshot',
      'browser_tabs',
    ]);
    expect(names).not.toContain('previews_trial');

    const timersBefore = pendingTimers.size;
    const read = await call('browser_readUrl', { url: `${origin}/errors` });
    expect(pendingTimers.size).toBe(timersBefore);
    expect(read).toMatchObject({
      isError: false,
      body: {
        url: `${origin}/errors`,
        title: '错误页',
        tab: 'site',
        settled: true,
        logs: {
          console: [{ level: 'error', text: '页面错误' }],
          requests: [{ url: `${origin}/missing.js`, status: 404 }],
        },
      },
    });
    expect((await t.call(listConfirmationsOp, { id: conversationId })).body.items).toEqual([]);
  });

  it('复用用户网站登录，但在可操作网站也拦截自动 POST 和 WebSocket，读完关闭临时标签页', async () => {
    const login = await t.call(openLoginTabOp, { url: `${origin}/sign-in` });
    const targets = async () =>
      z
        .object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string() })) })
        .parse(await host.request({ kind: 'cdp', tabId: login.body.tabId, method: 'Target.getTargets' }))
        .targetInfos.filter((target) => target.type === 'page')
        .map((target) => target.targetId)
        .sort();
    const before = await targets();

    const timersBefore = pendingTimers.size;
    const read = await t.call(readWebsiteOp, { url: `${origin}/account` });
    expect(pendingTimers.size).toBe(timersBefore);
    expect(read.status).toBe(200);
    expect(read.body.page).toContain('欢迎回来');
    expect(read.body.logs.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'POST', url: `${origin}/write`, blocked: 'read_only' }),
      ]),
    );
    expect(writes).toEqual([]);
    expect(await targets()).toEqual(before);
  });

  it('共享 Worker 无法归属单个标签页时拒绝运行，不向只读网站写入并记录原因', async () => {
    const read = await t.call(readWebsiteOp, { url: `${origin}/shared-worker` });
    expect(read.status).toBe(200);
    expect(writes).toEqual([]);
    expect(t.logs).toEqual(
      expect.arrayContaining([expect.objectContaining({ msg: 'browser unowned worker blocked' })]),
    );
  });

  it('拒绝非法与未授权地址，登录页与导航失败显式报错；失败路径不留下标签页', async () => {
    await host.request({
      kind: 'open',
      tabId: 'observer',
      partition: 'test-observer',
      userFacing: false,
      viewport: VIEWPORT_SIZES.desktop,
      policy: { previewOrigins: [], sites: [] },
      integratedAuthServers: [],
      network: { proxy: null, certificates: [] },
    });
    const targets = async () =>
      z
        .object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string() })) })
        .parse(await host.request({ kind: 'cdp', tabId: 'observer', method: 'Target.getTargets' }))
        .targetInfos.filter((target) => target.type === 'page')
        .map((target) => target.targetId)
        .sort();
    const before = await targets();
    for (const [url, status, code] of [
      ['file:///etc/hosts', 400, ErrorCode.ValidationFailed],
      [origin.replace('://', '://user:password@'), 400, ErrorCode.ValidationFailed],
      [`${origin.replace('127.0.0.1', 'localhost')}/article`, 403, ErrorCode.BrowserSiteNotAllowed],
      [`${origin}/login`, 409, ErrorCode.BrowserLoginRequired],
      [`${origin}/redirect`, 502, ErrorCode.BrowserReadFailed],
    ] as const) {
      const timersBefore = pendingTimers.size;
      const read = await t.call(readWebsiteOp, { url });
      expect(pendingTimers.size).toBe(timersBefore);
      expect(read.status).toBe(status);
      expect(read.body).toMatchObject({ error: { code } });
      expect(await targets()).toEqual(before);
    }
    expect(readHosts.some((hostname) => hostname.startsWith('localhost:'))).toBe(false);
    const denied = await call('browser_readUrl', { url: `${origin}/login` });
    expect(denied).toMatchObject({
      isError: true,
      body: { code: ErrorCode.BrowserLoginRequired, hint: expect.any(String) },
    });
    await host.request({ kind: 'close', tabId: 'observer' });
  });

  it('同一页签可以填表，提交需要确认，表单变化或取消授权使旧操作失效', async () => {
    const { project } = await addProject(t, {
      files: {
        'server.mjs': `import { createServer } from 'node:http';
          createServer((req, res) => {
            if (req.method === 'POST') {
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
              res.end('<h1>已提交</h1>');
              return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<form method="post" action="/save"><input name="title" aria-label="名称"><button>保存</button></form>');
          }).listen(Number(process.env.PORT), '127.0.0.1');`,
      },
    });
    await t.call(updateProjectOp, {
      id: project.id,
      preview: { command: 'node server.mjs', setupCommand: null, readyPath: '/', pages: ['/'], extraOrigins: [] },
    });
    const reviewing = taskReaches(t, 'plan_review');
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      checkpoints: { confirm_plan: true },
    });
    await reviewing;
    await t.call(startPreviewOp, { taskId: task.id });
    const { tabId } = (await t.call(openUserTabOp, { taskId: task.id })).body;
    const binding = { id: conversationId, preview: { taskId: task.id, tabId } };
    await t.call(bindAssistantPreviewOp, binding);
    const initial = await call('browser_read');
    const refOf = (body: unknown, label: string) => {
      const snapshot = z.object({ page: z.string() }).parse(body).page;
      const ref = new RegExp(`"${label}"[^\n]*\\[ref=(e\\d+)\\]`).exec(snapshot)?.[1];
      if (ref === undefined) throw new Error(`Missing ${label} in ${snapshot}`);
      return ref;
    };
    const type = { kind: 'type', ref: refOf(initial.body, '名称'), text: '回归订单' };
    expect(await call('assistant_actBrowser', { action: type })).toMatchObject({ isError: true });
    const grant = await t.call(controlAssistantBrowserOp, { id: conversationId, tabId, enabled: true });
    expect(grant.body).toEqual({ enabled: true });
    const snapshot = await call('browser_read');
    const typed = await call('assistant_actBrowser', { action: { ...type, ref: refOf(snapshot.body, '名称') } });
    expect(typed).toMatchObject({ isError: false });
    const action = { kind: 'click', ref: refOf(typed.body, '保存') };
    const requested = await call('assistant_actBrowser', { action });
    expect(requested.body).toMatchObject({ status: 'needs_confirmation' });
    const confirm = (body: Record<string, unknown>) =>
      t.call(confirmAssistantCallOp, { id: String(body.confirmation_id), alwaysAllow: false });
    expect((await t.call(listConfirmationsOp, { id: conversationId })).body.items.at(-1)?.input).toMatchObject({
      target: '保存',
      fields: ['名称 · 回归订单'],
      write: { method: 'POST', path: '/save' },
    });
    expect((await call('browser_read')).body.page).not.toContain('已提交');
    await host.request({
      kind: 'cdp',
      tabId,
      method: 'Runtime.evaluate',
      params: {
        expression: 'document.querySelector("input").value = "changed"',
      },
    });
    expect((await confirm(requested.body)).body.result).toMatchObject({
      ok: false,
      error: { code: ErrorCode.BrowserRefStale },
    });
    const second = await call('assistant_actBrowser', { action });
    await t.call(bindAssistantPreviewOp, { id: conversationId, preview: null });
    expect((await confirm(second.body)).body.result).toMatchObject({ ok: false });
    await t.call(bindAssistantPreviewOp, binding);
    await expect
      .poll(async () => (await t.call(controlAssistantBrowserOp, { id: conversationId, tabId, enabled: true })).status)
      .toBe(200);
    await t.call(setConversationPermissionModeOp, { id: conversationId, permissionMode: 'full' });
    const last = await call('browser_read');
    const direct = await call('assistant_actBrowser', { action: { ...action, ref: refOf(last.body, '保存') } });
    expect(direct.body).toMatchObject({ page: expect.stringContaining('已提交'), blockedWrites: [] });
    expect((await t.call(listConfirmationsOp, { id: conversationId })).body.items).toHaveLength(2);
  });

  it('一次授权执行筛选和查看，拦截伪装的写入，接管时作废确认并保留同一个页签', async () => {
    const { project } = await addProject(t, {
      files: {
        'server.mjs': `import { createServer } from 'node:http';
          createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            if (req.url.startsWith('/records/delete')) return res.end('<p>已删除</p>');
            if (req.url === '/manual') return res.end('manual write');
            if (req.url === '/send') return res.end('<p>已发送</p>');
            res.end(\`
              <input aria-label="订单号" id="order">
              <button id="filter" onclick="result.textContent='筛选结果'">筛选</button>
              <button id="details" onclick="result.textContent='订单详情'">查看详情</button>
              <button id="lookup" onclick="fetch('/records/delete?entry=private').catch(() => {})">查询</button>
              <a href="/records/delete?entry=private">删除</a>
              <form action="/send" method="post"><button>发送</button></form>
              <div id="result"></div>\`);
          }).listen(Number(process.env.PORT), '127.0.0.1');`,
      },
    });
    await t.call(updateProjectOp, {
      id: project.id,
      preview: { command: 'node server.mjs', setupCommand: null, readyPath: '/', pages: ['/'], extraOrigins: [] },
    });
    const preparing = taskReaches(t, 'plan_review');
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      checkpoints: { confirm_plan: true },
    });
    await preparing;
    await t.call(startPreviewOp, { taskId: task.id });
    const { tabId } = (await t.call(openUserTabOp, { taskId: task.id })).body;
    const id = conversationId;
    await t.call(bindAssistantPreviewOp, { id, preview: { taskId: task.id, tabId } });
    const scope = { id, tabId };
    const control = await t.call(controlAssistantBrowserOp, { ...scope, enabled: true });
    expect(control.body).toEqual({ enabled: true });
    const info = async () => (await t.call(getAssistantBrowserControlOp, scope)).body;
    const refOf = (page: unknown, label: string) => {
      const snapshot = z.string().parse(page);
      const ref = new RegExp(`"${label}"[^\n]*\\[ref=(e\\d+)\\]`).exec(snapshot)?.[1];
      if (ref === undefined) throw new Error(`Missing ${label} in ${snapshot}`);
      return ref;
    };
    const click = async (label: string) => {
      const { body } = await call('browser_read');
      return call('assistant_actBrowser', { action: { kind: 'click', ref: refOf(body.page, label) } });
    };
    const initial = await call('browser_read');
    expect(
      await call('assistant_actBrowser', {
        action: { kind: 'type', ref: refOf(initial.body.page, '订单号'), text: 'private-order-number' },
      }),
    ).toMatchObject({ isError: false, body: { page: expect.stringContaining('private-order-number') } });
    const selection = { taskId: task.id, tabId };
    const hidden = { ...selection, hidden: true };
    const reading = t.app.services.browser.readPreview(id);
    t.app.services.browser.bindPreview(id, hidden);
    await expect(reading).rejects.toMatchObject({ code: ErrorCode.BrowserNotOpen });
    expect(await call('browser_read')).toMatchObject({ isError: true, body: { code: ErrorCode.BrowserNotOpen } });
    const filter = { kind: 'click', ref: refOf(initial.body.page, '筛选') };
    expect(await call('assistant_actBrowser', { action: filter })).toMatchObject({
      isError: true,
      body: { code: ErrorCode.BrowserNotOpen },
    });
    await t.call(bindAssistantPreviewOp, { id, preview: selection });
    expect((await info()).mode).toBe('assistant');
    const resumed = await call('browser_read');
    expect(resumed.body.page).toContain('private-order-number');
    expect(resumed.body.page).not.toContain('筛选结果');
    expect(await click('筛选')).toMatchObject({ isError: false, body: { page: expect.stringContaining('筛选结果') } });
    expect(await click('查看详情')).toMatchObject({
      isError: false,
      body: { page: expect.stringContaining('订单详情') },
    });
    expect(await click('查询')).toMatchObject({ isError: false, body: { blockedWrites: ['GET /records/delete'] } });
    expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);

    const deletion = await click('删除');
    expect(deletion.body).toMatchObject({ status: 'needs_confirmation' });
    expect((await t.call(handoffAssistantBrowserOp, { ...scope, manual: true })).status).toBe(204);
    expect((await info()).mode).toBe('manual');
    expect(await call('browser_read')).toMatchObject({ isError: true });
    const expired = await t.call(confirmAssistantCallOp, {
      id: String(deletion.body.confirmation_id),
      alwaysAllow: false,
    });
    expect(expired.body.result).toMatchObject({ ok: false });

    const manual = await host.request({
      kind: 'cdp',
      tabId,
      method: 'Runtime.evaluate',
      params: {
        expression: `(async () => {
        document.querySelector('#order').value = 'manual-state';
        return (await fetch('/manual', { method: 'POST' })).ok;
      })()`,
        returnByValue: true,
        awaitPromise: true,
      },
    });
    expect(manual).toMatchObject({ result: { value: true } });
    expect((await t.call(handoffAssistantBrowserOp, { ...scope, manual: false })).status).toBe(204);
    expect((await info()).mode).toBe('assistant');
    expect((await call('browser_read')).body.page).toContain('manual-state');

    const send = await click('发送');
    expect(send.body).toMatchObject({ status: 'needs_confirmation' });
    const approved = await t.call(confirmAssistantCallOp, {
      id: String(send.body.confirmation_id),
      alwaysAllow: false,
    });
    expect(approved.body.result).toMatchObject({ ok: true, output: { page: expect.stringContaining('已发送') } });
    await t.call(bindAssistantPreviewOp, { id, preview: null });
    const stored = await info();
    expect(stored.mode).toBe('off');
    expect(stored.activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'type', target: '订单号', outcome: 'done' }),
        expect.objectContaining({ kind: 'click', target: '筛选', outcome: 'done' }),
        expect.objectContaining({ kind: 'click', target: '查看详情', outcome: 'done' }),
        expect.objectContaining({
          kind: 'click',
          target: '查询',
          outcome: 'blocked',
          blockedRequests: [expect.stringMatching(/GET http:\/\/127.0.0.1:\d+\/records\/delete$/)],
        }),
        expect.objectContaining({ kind: 'click', target: '删除', outcome: 'confirmation' }),
        expect.objectContaining({ kind: 'take' }),
        expect.objectContaining({ kind: 'return' }),
        expect.objectContaining({ kind: 'click', target: '发送', outcome: 'done' }),
      ]),
    );
    expect(JSON.stringify(stored.activity)).not.toMatch(/private|manual-state/);
  });

  it('启动和停止预览都经确认，取消不执行；总是允许后直接执行并返回真实预览状态', async () => {
    const { project } = await addProject(t, {
      files: {
        'server.mjs': `import { createServer } from 'node:http';
createServer((req, res) => res.end('<h1>任务预览</h1>')).listen(Number(process.env.PORT), '127.0.0.1');`,
      },
    });
    await t.call(updateProjectOp, {
      id: project.id,
      preview: {
        command: 'node server.mjs',
        setupCommand: null,
        readyPath: '/',
        pages: ['/'],
        extraOrigins: [],
      },
    });
    const reviewing = taskReaches(t, 'plan_review');
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      checkpoints: { confirm_plan: true },
    });
    await reviewing;
    const args = { taskId: task.id };
    const cancelled = await call('previews_start', args);
    expect(cancelled.body).toMatchObject({ status: 'needs_confirmation' });
    await t.call(cancelAssistantCallOp, { id: String(cancelled.body.confirmation_id) });
    expect((await call('previews_get', args)).body).toMatchObject({ state: 'stopped', url: null });

    const requested = await call('previews_start', args);
    const started = await t.call(confirmAssistantCallOp, {
      id: String(requested.body.confirmation_id),
      alwaysAllow: true,
    });
    expect(started.body.result).toMatchObject({
      ok: true,
      output: { state: 'running', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) },
    });
    const stopped = await call('previews_stop', args);
    expect(stopped.body).toMatchObject({ status: 'needs_confirmation' });
    expect((await t.call(getPreviewOp, args)).body.state).toBe('running');
    await t.call(confirmAssistantCallOp, { id: String(stopped.body.confirmation_id) });
    expect((await call('previews_get', args)).body).toMatchObject({ state: 'stopped', url: null });
    expect((await call('previews_start', args)).body).toMatchObject({ state: 'running' });
    const missing = await call('previews_start', { taskId: 'not-a-task' });
    expect(missing).toMatchObject({ isError: true, body: { code: ErrorCode.StateTransitionInvalid } });
    await t.fake.settled();
  });
});
