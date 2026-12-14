import { createServer } from 'node:http';
import { _electron as electron, expect, test } from '@playwright/test';
import { createRepo } from './helpers.ts';

test('同一原生网页跟随会话首个动作，接管、交还、收起及撤销各自生效', async ({ request }) => {
  const site = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<title>核对订单</title><input aria-label="地区" /><script>window.sessionMarker = crypto.randomUUID()</script>',
    );
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
  try {
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    const headers = { Authorization: 'Bearer ' + token };
    const api = base + '/api/v1';
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('Missing site');
    const origin = 'http://127.0.0.1:' + address.port;
    await expect(
      await request.patch(api + '/settings', {
        headers,
        data: { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] },
      }),
    ).toBeOK();
    const create = await request.post(api + '/assistant/conversations', {
      headers,
      data: { title: '订单查看', projectId: null },
    });
    await expect(create).toBeOK();
    const { id } = await create.json();
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.getByRole('link', { name: '浏览器', exact: true }).click();
    const url = page.getByRole('textbox', { name: '地址栏' });
    await url.fill(origin);
    await url.press('Enter');
    await expect(button('核对订单')).toBeVisible();
    const attached = () =>
      app.evaluate(({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((c) => 'webContents' in c);
        return (view as Electron.WebContentsView | undefined)?.webContents.id ?? null;
      });
    await expect.poll(attached).toEqual(expect.any(Number));
    const tab = await attached();
    if (tab === null) throw new Error('Missing personal tab');
    const run = (script: string) =>
      app.evaluate(({ webContents }, { tab, script }) => webContents.fromId(tab)?.executeJavaScript(script, true), {
        tab,
        script,
      });
    await button('允许操作').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('目标对话').selectOption(id);
    await dialog.getByRole('button', { name: '允许操作' }).click();
    await expect(button('我来接管')).toBeVisible();
    const marker = await run('window.sessionMarker');
    expect(marker).toEqual(expect.any(String));
    await page.getByRole('navigation').getByRole('button', { name: '订单查看', exact: true }).click();
    const tabs = page.getByRole('tablist', { name: '工作台标签' });
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await expect(input).toBeEnabled();
    await expect(page.getByRole('complementary', { name: '应用助手' })).toHaveCount(0);
    await expect(button('发送')).toHaveCount(1);
    await expect(tabs).toHaveCount(0);
    const fill = async (text: string) => {
      const done = '已检查' + text;
      const result = await request.post(api + '/dev/fake-opencode/scripts', {
        headers,
        data: {
          match: { agent: 'aw-assistant' },
          steps: [
            { type: 'callTool', server: 'assistant', name: 'browser_read', args: {} },
            {
              type: 'callTool',
              server: 'assistant',
              name: 'assistant_actBrowser',
              args: { action: { kind: 'type', ref: 'e1', clear: true, text } },
            },
            { type: 'text', text: done },
          ],
        },
      });
      await expect(result).toBeOK();
      await input.fill('检查' + text);
      await input.press('Enter');
      await expect(page.getByTestId('home-messages').getByText(done, { exact: true })).toBeVisible();
    };
    const field = () => run('document.querySelector("input").value');
    await fill('上海');
    await expect(tabs.getByRole('tab', { name: /核对订单/ })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(attached).toBe(tab);
    expect(await field()).toBe('上海');
    await button('我来接管').click();
    await expect(button('交回助手')).toBeVisible();
    await run('document.querySelector("input").value="浙江"');
    await fill('未交还');
    expect(await field()).toBe('浙江');
    await button('交回助手').click();
    await expect(button('我来接管')).toBeVisible();
    await button('新标签页').click();
    await expect.poll(attached).toBeNull();
    await fill('江苏');
    expect(await field()).toBe('江苏');
    await expect(tabs.getByRole('tab', { name: '新标签页' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('complementary', { name: '新标签页' }).getByRole('button', { name: '收起工作台' }).click();
    await fill('广东');
    expect(await field()).toBe('广东');
    await expect(tabs).toHaveCount(0);
    await button('查看网页').click();
    await expect.poll(attached).toBe(tab);
    await button('全部标签').click();
    await expect.poll(attached).toBeNull();
    await page.keyboard.press('Escape');
    await expect.poll(attached).toBe(tab);
    await button('撤销授权').click();
    await expect(button('我来接管')).toHaveCount(0);
    await fill('已撤销');
    expect(await field()).toBe('广东');
    expect(await run('window.sessionMarker')).toBe(marker);
  } finally {
    await app.close();
    site.close();
  }
});

test('两个任务同时检查同一网址，切换工作台标签只展示所属尝试', async ({ request }) => {
  const site = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>退款页</title><button>检查退款</button>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
  try {
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    const headers = { Authorization: 'Bearer ' + token };
    const api = base + '/api/v1';
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('Missing site');
    const target = 'http://127.0.0.1:' + address.port + '/';
    const post = async (path: string, data: object) => {
      const result = await request.post(api + path, { headers, data });
      await expect(result).toBeOK();
      return result;
    };
    const { id: projectId } = await (await post('/projects', { repoPath: createRepo() })).json();
    const { id: conversationId } = await (
      await post('/assistant/conversations', { title: '退款核对', projectId })
    ).json();
    const { items } = await (await request.get(api + '/workflows', { headers })).json();
    const workflowId = items.find((w: { key: string }) => w.key === 'browser_test').id;
    const start = async (requirement: string) => {
      await post('/dev/fake-opencode/scripts', {
        match: { title: '· 执行浏览器测试' },
        steps: [{ type: 'callTool', name: 'browser_open', args: { url: target } }, { type: 'hang' }],
      });
      const { id, key } = await (
        await post('/tasks', { projectId, workflowId, requirement, browserTest: { target, writes: [] }, start: false })
      ).json();
      await post('/tasks/' + id + '/start', {});
      const session = async () =>
        (await (await request.get(api + '/tasks/' + id + '/preview/sessions', { headers })).json()).testTab;
      await expect.poll(session).toBeDefined();
      return { id, key, attempt: (await session()).attemptId };
    };
    const a = await start('退款列表');
    const b = await start('退款详情');
    expect(a.attempt).not.toBe(b.attempt);
    const page = await app.firstWindow();
    await page.goto(base + '/?conversation=' + conversationId);
    const open = async (id: string) => {
      await page.getByRole('button', { name: '新标签页', exact: true }).click();
      const start = page.getByRole('complementary', { name: '新标签页' });
      const choice = start.getByRole('combobox', { name: '任务预览' });
      await expect(choice).toBeVisible();
      await choice.selectOption(id);
      await page.getByRole('button', { name: /第 1 次尝试 · 实时观看/ }).click();
      await expect(page.getByTestId('browser-test-surface')).toBeVisible();
    };
    const watching = (id: string) =>
      app.evaluate(({ BrowserWindow, session }, id) => {
        const view = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
        return (
          view &&
          'webContents' in view &&
          (view.webContents as Electron.WebContents).session === session.fromPartition('aw-attempt-' + id)
        );
      }, id);
    await open(a.id);
    await expect.poll(() => watching(a.attempt)).toBe(true);
    await open(b.id);
    await expect.poll(() => watching(b.attempt)).toBe(true);
    await page.getByRole('tab', { name: '网页测试 · ' + a.key }).click();
    await expect.poll(() => watching(a.attempt)).toBe(true);
    await post('/tasks/' + b.id + '/cancel', {});
    await expect.poll(() => watching(a.attempt)).toBe(true);
    await post('/tasks/' + a.id + '/cancel', {});
  } finally {
    await app.close();
    site.close();
  }
});

test('点击行内网址直接在对话右侧打开个人浏览器，保留查询参数且不授权助手', async ({ request }) => {
  const site = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>示例站点</title>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
  try {
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('Missing site');
    const url = `http://127.0.0.1:${address.port}/help?a=1&b=2#start`;
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    const headers = { Authorization: `Bearer ${token}` };
    const created = await request.post(`${base}/api/v1/assistant/conversations`, {
      headers,
      data: { projectId: null },
    });
    await expect(created).toBeOK();
    const { id } = await created.json();
    await expect(
      await request.post(`${base}/api/v1/dev/fake-opencode/scripts`, {
        headers,
        data: {
          match: { agent: 'aw-assistant' },
          steps: [{ type: 'text', text: `请查看 \`${url}\`。` }],
        },
      }),
    ).toBeOK();
    const page = await app.firstWindow();
    await page.goto(`${base}/?conversation=${id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('查阅帮助');
    await input.press('ControlOrMeta+Enter');
    const messages = page.getByTestId('home-messages');
    await messages.getByRole('link', { name: url }).click();
    await expect(page.getByRole('tab', { name: '示例站点' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '地址栏' })).toHaveValue(url);
    await expect(page.getByRole('button', { name: '允许操作', exact: true })).toBeVisible();
    await expect(messages).toBeVisible();
    await expect(page).toHaveURL(new RegExp(id));
  } finally {
    await app.close();
    site.close();
  }
});
