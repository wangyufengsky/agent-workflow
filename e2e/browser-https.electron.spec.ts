import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server } from 'node:net';
import { ThemeId } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { createTestCertificates } from '../packages/server/test/helpers/tls.ts';

async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing site address');
  return address.port;
}

test('内网入口跳到 HTTPS 登录页，补充企业 CA 后在原标签刷新即可继续', async ({ request }, info) => {
  const [ca, other] = await Promise.all([createTestCertificates(['127.0.0.1']), createTestCertificates(['127.0.0.1'])]);
  const login = createHttpsServer({ cert: ca.certPem, key: ca.keyPem }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>统一登录</title><h1>内网登录页</h1>');
  });
  const target = `https://127.0.0.1:${await listen(login)}/sso/login?return=example`;
  const portal = createServer((_req, res) => {
    res.writeHead(302, { location: target });
    res.end();
  });
  const entry = `http://127.0.0.1:${await listen(portal)}/`;
  const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
  try {
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    const page = await app.firstWindow();
    await page.getByRole('link', { name: '浏览器', exact: true }).click();
    const browser = page.getByRole('region', { name: '个人浏览器' });
    const address = browser.getByRole('textbox', { name: '地址栏' });
    await address.fill(entry);
    await address.press('Enter');
    const warning = browser.getByRole('alert');
    await expect(warning).toContainText('ERR_CERT_AUTHORITY_INVALID');
    await expect(warning).toContainText(new URL(target).host);
    await expect(warning).not.toContainText('return=example');
    await expect(address).toHaveValue(target);
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await expect(
        await request.patch(`${base}/api/v1/settings`, {
          headers: { Authorization: `Bearer ${token}` },
          data: { 'ui.theme': theme },
        }),
      ).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.screenshot({
        path: info.outputPath(`browser-https-${theme}.png`),
        scale: 'css',
        animations: 'disabled',
      });
    }
    const settings = warning.getByRole('link', { name: '打开证书设置' });
    const back = page.getByRole('navigation').getByRole('button', { name: '浏览器', exact: true });
    await settings.click();
    const field = page.getByRole('textbox', { name: '额外信任的 CA 证书' });
    await expect(field).toBeInViewport();
    const save = () =>
      page.waitForResponse((r) => r.url() === `${base}/api/v1/settings` && r.request().method() === 'PATCH');
    // 另一家机构即使同名也不能让登录页通过。
    const unrelated = save();
    await field.fill(other.caPem);
    await field.blur();
    expect((await unrelated).status()).toBe(200);
    await back.click();
    await expect(address).toHaveValue(target);
    const refused = page.waitForResponse((r) => r.url().endsWith('/navigate'));
    await address.press('Enter');
    expect((await refused).status()).toBe(502);
    await expect(warning).toContainText('ERR_CERT_AUTHORITY_INVALID');
    await settings.click();
    await expect(field).toHaveValue(other.caPem);
    const imported = save();
    await page.getByLabel('从文件添加…').setInputFiles({
      name: 'company.cer',
      mimeType: 'application/pkix-cert',
      buffer: new X509Certificate(ca.caPem).raw,
    });
    expect((await imported).status()).toBe(200);
    await expect(field).toHaveValue(other.caPem + ca.caPem);
    await back.click();
    await expect(address).toHaveValue(target);
    await browser.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(browser.getByRole('button', { name: '统一登录', exact: true })).toBeVisible();
    await expect(browser.getByRole('alert')).toHaveCount(0);
    await expect(address).toHaveValue(target);
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow, WebContentsView }) => {
          const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((v) => v instanceof WebContentsView);
          return view?.webContents.executeJavaScript('document.body.innerText');
        }),
      )
      .toBe('内网登录页');
  } finally {
    await app.close();
    portal.close();
    login.close();
  }
});
