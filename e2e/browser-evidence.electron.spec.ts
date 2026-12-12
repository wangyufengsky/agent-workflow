import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_NAME_HEADER } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';

test('从个人页选择元素、截图和失败请求，定位开发源码，授权操作后可接管、交回与撤销', async ({ request }, info) => {
  const showResults = Promise.withResolvers<void>();
  const site = createServer((req, res) => {
    if (req.url === '/list') {
      void showResults.promise.then(() => res.end('[]'));
      return;
    }
    if (req.url?.startsWith('/api/orders')) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ reason: 'timeout', token: 'fake-reply' }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<title>排查订单</title>
      <button id="orders" style="background:white;width:144px;text-align:left" onclick="fetch('/list').then(()=>this.textContent='筛选完成')">筛选</button>
      <input aria-label="订单" value="fake-form" style="position:absolute;left:40px;top:60px;background:red;width:150px;height:32px"/>
      <p>Authorization: Bearer fake-text</p>
      <a id="popup" target="_blank" href="/popup">新窗口</a>
      <script>
      console.error("订单错误 Cookie: sid=fake-log");
      fetch('/api/orders?token=fake-url&q=ordered').then(r=>r.text());
      </script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
  try {
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const origin = `http://127.0.0.1:${address.port}`;
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    const headers = { Authorization: `Bearer ${token}` };
    const api = `${base}/api/v1`;
    async function post(path: string, data: object) {
      const response = await request.post(api + path, { headers, data });
      await expect(response).toBeOK();
      return response;
    }
    await expect(
      await request.patch(`${api}/settings`, {
        headers,
        data: { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] },
      }),
    ).toBeOK();
    const repoPath = mkdtempSync(join(tmpdir(), 'aw-evidence-'));
    const project = await (await post('/projects/git-init', { repoPath })).json();
    writeFileSync(join(repoPath, 'route.ts'), "export const route = '/api/orders';");
    const { id } = await (
      await post('/assistant/development/conversations', { projectId: project.id, kind: 'direct', agentId: 'build' })
    ).json();
    const page = await app.firstWindow();
    await page.getByRole('link', { name: '浏览器', exact: true }).click();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const addressBar = page.getByRole('textbox', { name: '地址栏' });
    await addressBar.fill(origin);
    await addressBar.press('Enter');
    await expect(button('排查订单')).toBeVisible();
    const guest = () =>
      app.evaluate(({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((item) => 'webContents' in item);
        return (view as Electron.WebContentsView | undefined)?.webContents.id;
      });
    await expect.poll(guest).toEqual(expect.any(Number));
    const guestId = await guest();
    if (!guestId) throw new Error('Not placed');
    const run = (script: string) =>
      app.evaluate(
        ({ webContents }, { guestId, script }) => webContents.fromId(guestId)?.executeJavaScript(script, true),
        { guestId, script },
      );
    await button('选择网页元素').click();
    await expect(page.getByText('请在网页上点选元素，按 Esc 取消。')).toBeVisible();
    await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id);
      if (!contents) throw new Error('Missing tab');
      contents.focus();
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await contents.debugger.sendCommand('Input.dispatchMouseEvent', {
          type,
          x: 20,
          y: 17,
          button: 'left',
          clickCount: 1,
        });
    }, guestId);
    const drawer = page.getByRole('dialog', { name: '网页证据' });
    await expect(drawer.getByLabel(/所选元素.*#orders/)).toBeChecked();
    await drawer.getByLabel('目标对话').selectOption(id);
    await drawer.getByLabel('当前视口截图').check();
    await drawer.getByLabel(/订单错误/).check();
    await drawer.getByLabel(/GET.*api\/orders.*503/).check();
    await drawer.getByLabel('响应片段').check();
    await expect(drawer).not.toContainText('fake-');
    await button('查找相关源码').click();
    await expect(button('route.ts:1')).toBeVisible();
    await button('预览证据').click();
    await expect(drawer).toContainText('timeout');
    await expect(drawer).not.toContainText('fake-');
    const screenshot = drawer.getByRole('img', { name: '当前视口截图' });
    await expect(screenshot).toBeVisible();
    const viewport = await run('({width:innerWidth,height:innerHeight})');
    const rgb = await screenshot.evaluate(async (image: HTMLImageElement, viewport) => {
      await image.decode();
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('No canvas');
      ctx.drawImage(image, 0, 0, viewport.width, viewport.height);
      return [...ctx.getImageData(100, 78, 1, 1).data];
    }, viewport);
    expect(rgb.slice(0, 3).every((channel) => channel < 10)).toBe(true);
    await page.screenshot({ path: info.outputPath('evidence.png') });
    const uploaded = (extension: string) =>
      page.waitForResponse(
        (r) =>
          r.url().endsWith('/attachments') &&
          r.request().headers()[ATTACHMENT_NAME_HEADER.toLowerCase()]?.endsWith(extension) === true,
      );
    const text = uploaded('.txt');
    const image = uploaded('.jpg');
    await button('加入对话草稿').click();
    const files = await Promise.all([text, image].map(async (item) => (await item).json()));
    const input = page.getByRole('textbox', { name: '发给助手的消息' });
    const send = async (message: string) => {
      await input.fill(message);
      await button('发送').click();
    };
    const queue = (steps: unknown[]) =>
      post('/dev/fake-opencode/scripts', { match: { agent: 'aw-development-build' }, steps });
    await queue([{ type: 'text', text: '已收到订单证据' }]);
    await send('检查失败请求');
    await expect(page.getByText('已收到订单证据', { exact: true })).toBeVisible();
    const transcript = async () =>
      JSON.stringify(await (await request.get(`${api}/assistant/conversations/${id}/transcript`, { headers })).json());
    for (const file of files) expect(await transcript()).toContain(file.id);
    const access = async () => (await (await request.get(`${api}/browser/personal`, { headers })).json()).access;
    expect(await access()).toBeNull();
    await button('允许操作').click();
    await page.getByRole('dialog').getByRole('button', { name: '允许操作' }).click();
    await expect(button('我来接管')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByLabel('网页缩放').selectOption('125');
    await expect.poll(() => run('document.querySelector("#orders").textContent')).toBe('筛选');
    const indicator = () =>
      app.evaluate(({ BrowserWindow }, id) => {
        const win = BrowserWindow.getAllWindows()[0];
        const marker = win?.getChildWindows().find((w) => w.isVisible());
        const view = win?.contentView.children.find(
          (c) => 'webContents' in c && (c.webContents as Electron.WebContents).id === id,
        );
        if (!win || !marker || !view) return null;
        const rect = marker.getBounds();
        const origin = win.getContentBounds();
        const slot = view.getBounds();
        return {
          left: rect.x - origin.x - slot.x,
          top: rect.y - origin.y - slot.y,
          width: rect.width,
          height: rect.height,
          layers: marker.contentView.children.length,
          focused: marker.isFocused(),
        };
      }, guestId);
    const target = await run('document.querySelector("#orders").getBoundingClientRect().toJSON()');
    await queue([
      { type: 'callTool', server: 'assistant', name: 'browser_read', args: {} },
      {
        type: 'callTool',
        server: 'assistant',
        name: 'assistant_actBrowser',
        args: { action: { kind: 'click', ref: 'e1' } },
      },
      { type: 'text', text: '已执行筛选' },
    ]);
    await send('筛选订单');
    try {
      await expect(page.getByText('助手正在控制 · 点击', { exact: true })).toBeVisible();
      await expect.poll(indicator).toMatchObject({ layers: 5, focused: false });
      const rect = await indicator();
      if (!rect) throw new Error('Missing operation indicator');
      for (const k of ['left', 'top', 'width', 'height'] as const)
        expect(Math.abs(rect[k] - target[k] * 1.25)).toBeLessThanOrEqual(2);
      // 在指针中心采样网站自己的截图，只有按钮的白色背景。
      const shot = await app.evaluate(async ({ webContents }, id) => {
        const view = webContents.fromId(id);
        if (!view) throw new Error('Lost the original tab');
        return (await view.capturePage()).toDataURL();
      }, guestId);
      const center = await page.evaluate(
        async ({ shot, width, target }) => {
          const image = new Image();
          image.src = shot;
          await image.decode();
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Missing canvas');
          const scale = image.width / width;
          ctx.drawImage(image, -(target.left + target.width / 2) * scale, -(target.top + target.height / 2) * scale);
          return [...ctx.getImageData(0, 0, 1, 1).data];
        },
        { shot, width: await run('innerWidth'), target },
      );
      expect(center).toEqual([255, 255, 255, 255]);
      await button('收藏夹').click();
      await expect.poll(guest).toBeUndefined();
      await expect
        .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getChildWindows().length))
        .toBe(0);
      await page.keyboard.press('Escape');
      await expect.poll(guest).toBe(guestId);
    } finally {
      showResults.resolve();
    }
    await expect(page.getByText('已执行筛选', { exact: true })).toBeVisible();
    await expect.poll(() => run('document.querySelector("#orders").textContent')).toBe('筛选完成');
    await expect.poll(indicator).toBeNull();
    await expect(page.getByText('助手正在控制 · 点击', { exact: true })).toHaveCount(0);
    await button('我来接管').click();
    await expect(button('交回助手')).toBeVisible();
    await button('交回助手').click();
    await expect(button('我来接管')).toBeVisible();
    await button('撤销授权').click();
    await expect.poll(access).toBeNull();
    await run("document.querySelector('#popup').click()");
    await expect(addressBar).toHaveValue(`${origin}/popup`);
    await button('允许读取').click();
    await page.getByRole('dialog').getByRole('button', { name: '允许读取' }).click();
    await expect(button('撤销授权')).toBeVisible();
    await page
      .getByRole('complementary', { name: '应用助手' })
      .getByRole('button', { name: '新对话', exact: true })
      .click();
    await expect.poll(access).toBeNull();
  } finally {
    showResults.resolve();
    await app.close();
    site.close();
  }
});
