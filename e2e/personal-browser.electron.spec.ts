import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PERSONAL_PARTITION, ThemeId } from '@aw/shared';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';

async function localSite(title: string) {
  const server = createServer((req, res) => {
    if (req.url === '/download' || req.url === '/cancel') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename=example.txt',
      });
      if (req.url === '/download') res.end('download-ok');
      // 送足首块供 Chromium 判定文件类型，保留未结束的响应来验证取消。
      else res.write(Buffer.alloc(64 * 1024));
      return;
    }
    if (req.url === '/enter') {
      res.writeHead(303, { location: '/profile', 'set-cookie': 'personal=active; Max-Age=3600; HttpOnly; Path=/' });
      res.end();
      return;
    }
    const user = req.headers.cookie?.includes('personal=active') ? '个人用户' : '访客';
    const heading = req.url === '/profile' ? user : title;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<title>${heading}</title><h1>${heading}</h1><form action="/enter" method="post"><button>登录</button></form>
      <a id="download" href="/download">下载</a><a id="cancel" href="/cancel">取消</a>
      <a id="next" target="_blank" href="/next">打开链接</a>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

let app: ElectronApplication;
let sites: Server[];
test.afterEach(async () => {
  await app.close();
  for (const server of sites) server.close();
});

test('从空库浏览两个网站，切换和分屏沿用页面，个人登录与收藏在重启后保留', async ({ request }) => {
  // 同一旅程包含两次 Electron 完整启动和退出。
  test.setTimeout(90_000);
  const a = await localSite('文档中心');
  const b = await localSite('示例项目');
  sites = [a.server, b.server];
  const dataDir = mkdtempSync(join(tmpdir(), 'aw-personal-test-'));
  async function launch() {
    app = await electron.launch({
      args: ['e2e/fixtures/user-preview/main.cjs'],
      env: { ...process.env, AW_PERSONAL_TEST_DIR: dataDir },
    });
    await app.evaluate(async () => globalThis.previewHarness.ready);
    const page = await app.firstWindow();
    await page.getByRole('link', { name: '浏览器', exact: true }).click();
    return page;
  }
  const page = await launch();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const url = page.getByRole('textbox', { name: '地址栏' });
  const visit = async (address: string) => {
    await url.fill(address);
    await url.press('Enter');
  };
  const attached = () =>
    app.evaluate(({ BrowserWindow }) => {
      const child = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
      return child !== undefined && 'webContents' in child ? (child.webContents as Electron.WebContents).id : null;
    });
  await visit(a.origin);
  await expect(button('文档中心')).toBeVisible();
  await expect.poll(attached).toEqual(expect.any(Number));
  const original = await attached();
  if (original === null) throw new Error('Missing personal view');
  const inPage = (code: string) =>
    app.evaluate(({ webContents }, { id, code }) => webContents.fromId(id)?.executeJavaScript(code, true), {
      id: original,
      code,
    });
  expect(await inPage("typeof window.aw + ',' + typeof require")).toBe('undefined,undefined');
  await inPage("document.querySelector('button').click()");
  await expect(button('个人用户')).toBeVisible();
  const currentPage = () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.getURL(), original);
  await expect.poll(currentPage).toBe(`${a.origin}/profile`);
  await page.getByRole('region', { name: '个人浏览器' }).getByRole('button', { name: '后退' }).click();
  await expect.poll(currentPage).toBe(`${a.origin}/`);
  await expect(url).toHaveValue(`${a.origin}/`);
  await page.getByRole('region', { name: '个人浏览器' }).getByRole('button', { name: '前进' }).click();
  await expect(url).toHaveValue(`${a.origin}/profile`);
  await button('收藏此页').click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('个人用户');
  await expect.poll(attached).toBeNull();
  await page.keyboard.press('Escape');
  await expect.poll(attached).toBe(original);
  await button('新建标签页').click();
  await expect(url).toHaveValue('');
  await visit(b.origin);
  await expect(button('示例项目')).toBeVisible();
  await button('个人用户').click();
  await expect.poll(attached).toBe(original);
  await page.getByLabel('网页缩放').selectOption('125');
  await expect
    .poll(() => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.getZoomFactor(), original))
    .toBeCloseTo(1.25);
  await button('在独立窗口打开').click();
  await expect(button('移回主窗口')).toBeVisible();
  await expect.poll(attached).toBeNull();
  await app.evaluate(({ BaseWindow }, id) => {
    const detached = BaseWindow.getAllWindows().find((w) =>
      w.contentView.children.some(
        (child) => 'webContents' in child && (child.webContents as Electron.WebContents).id === id,
      ),
    );
    if (detached === undefined) throw new Error('No detached browser window');
    detached.close();
  }, original);
  await expect.poll(attached).toBe(original);

  await button('与助手分屏').click();
  await expect(page.getByRole('complementary', { name: '应用助手' })).toBeVisible();
  await expect.poll(attached).toBe(original);
  await inPage("window.getSelection().selectAllChildren(document.querySelector('h1'))");
  await button('发给助手').click();
  await expect(drawer).toContainText('个人用户');
  await button('取消').click();
  const composer = page.getByRole('textbox', { name: '发给助手的消息' });
  await expect(composer).toHaveValue('');
  await button('发给助手').click();
  await button('页面快照').click();
  await expect(drawer).toContainText('打开链接');
  await button('放入输入框').click();
  await expect(composer).toHaveValue(/个人用户.*打开链接/s);
  await button('全屏浏览').click();
  await inPage("document.querySelector('#next').click()");
  await expect(url).toHaveValue(`${a.origin}/next`);

  const output = join(dataDir, 'saved.txt');
  for (const id of ['download', 'cancel']) {
    await app.evaluate(
      ({ session }, { partition, path }) => {
        session.fromPartition(partition).once('will-download', (_event, item) => item.setSavePath(path));
      },
      { partition: PERSONAL_PARTITION, path: id === 'download' ? output : join(dataDir, 'incomplete.txt') },
    );
    await inPage(`document.querySelector('#${id}').click()`);
    await button('下载').click();
    if (id === 'download') {
      await expect(drawer).toContainText('已完成');
      expect(readFileSync(output, 'utf8')).toBe('download-ok');
    } else {
      await expect(drawer).toContainText('下载中');
      await button('取消下载').click();
      await expect(drawer).toContainText('已取消');
    }
    await page.keyboard.press('Escape');
    await expect.poll(attached).toBe(original);
  }
  await button('浏览历史').click();
  await expect(drawer).toContainText('示例项目');
  await button('清除浏览历史').click();
  await expect(drawer).toContainText('还没有浏览记录');
  await page.keyboard.press('Escape');
  await page.getByRole('navigation').getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('navigation').getByRole('link', { name: '我的 Skill' }).click();
  await expect.poll(attached).toBeNull();
  await page.getByRole('navigation').getByRole('button', { name: '浏览器', exact: true }).click();
  await expect.poll(attached).toBe(original);

  const base = await app.evaluate(async () => globalThis.previewHarness.ready);
  const token = await app.evaluate(() => globalThis.previewHarness.token);
  for (const theme of [ThemeId.Default, ThemeId.Codex]) {
    await request.patch(`${base}/api/v1/settings`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { 'ui.theme': theme },
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await button('收藏夹').click();
    await expect(drawer).toContainText('个人用户');
    await page.screenshot({ path: `screenshots/personal-browser-${theme}.png`, animations: 'disabled' });
    await page.keyboard.press('Escape');
  }

  await app.close();
  const restarted = await launch();
  await restarted.getByRole('button', { name: '收藏夹' }).click();
  await restarted.getByRole('button', { name: /个人用户/ }).click();
  await expect(restarted.getByRole('button', { name: '个人用户', exact: true })).toBeVisible();
  await restarted.getByRole('button', { name: '关闭标签页「个人用户」' }).click();
  await expect.poll(attached).toBeNull();
});
