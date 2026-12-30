import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ThemeId } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { createTestCertificates } from '../packages/server/test/helpers/tls.ts';

async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing site address');
  return address.port;
}

test('核对登录站点指纹后临时信任，换证或重启仍要重新确认', async ({ request }, info) => {
  // 同一份个人浏览器数据完整启动两次。
  test.setTimeout(90_000);
  const [first, replacement] = await Promise.all([
    createTestCertificates(['127.0.0.1', 'localhost']),
    createTestCertificates(['127.0.0.1']),
  ]);
  const profile = await mkdtemp(join(tmpdir(), 'aw-https-personal-'));
  const launch = () =>
    electron.launch({
      args: ['e2e/fixtures/user-preview/main.cjs'],
      env: { ...process.env, AW_PERSONAL_TEST_DIR: profile },
    });
  let visits = 0;
  const login = createHttpsServer({ cert: first.certPem, key: first.keyPem }, (req, res) => {
    if (req.url?.startsWith('/login?')) visits++;
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end('<title>登录中心</title><h1>安全测试</h1>');
  });
  const target = `https://127.0.0.1:${await listen(login)}/login?return=portal`;
  const portal = createServer((_, res) => {
    res.writeHead(302, { location: target });
    res.end();
  });
  const entry = `http://127.0.0.1:${await listen(portal)}/`;
  let app = await launch();
  async function open() {
    await app.evaluate(async () => globalThis.previewHarness.ready);
    const page = await app.firstWindow();
    await page.getByRole('link', { name: '浏览器', exact: true }).click();
    const browser = page.getByRole('region', { name: '个人浏览器' });
    const address = browser.getByRole('textbox', { name: '地址栏' });
    await address.fill(entry);
    await address.press('Enter');
    await expect(address).toHaveValue(target);
    const advanced = browser.getByRole('button', { name: '高级', exact: true });
    await expect(advanced).toBeVisible();
    return { page, browser, advanced, address };
  }
  try {
    const { page, browser, advanced, address } = await open();
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const headers = { Authorization: `Bearer ${await app.evaluate(() => globalThis.previewHarness.token)}` };
    const settings = `${base}/api/v1/settings`;
    const review = page.getByRole('dialog', { name: '核对网站证书' });
    const trust = review.getByRole('button', { name: '信任并继续访问' });
    await advanced.click();
    await expect(review).toContainText(new URL(target).host);
    await expect(review).toContainText(new X509Certificate(first.certPem).fingerprint256);
    await expect(review).not.toContainText('return=portal');
    await expect(trust).toBeDisabled();
    await review.getByRole('checkbox').check();
    await review.getByRole('button', { name: '取消' }).click();
    await expect(advanced).toBeVisible();
    expect(visits).toBe(0);
    await advanced.click();
    await expect(trust).toBeDisabled();
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await expect(await request.patch(settings, { headers, data: { 'ui.theme': theme } })).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      if (theme === ThemeId.Codex) await review.getByRole('checkbox').check();
      await page.screenshot({ path: info.outputPath(`site-trust-${theme}.png`), scale: 'css', animations: 'disabled' });
    }
    await trust.click();
    await expect(browser.getByRole('button', { name: '登录中心', exact: true })).toBeVisible();
    await expect(browser.getByText('临时信任', { exact: true })).toBeVisible();
    await expect(browser.getByRole('alert')).toHaveCount(0);
    await expect(address).toHaveValue(target);
    expect(visits).toBe(1);
    const saved = await request.get(settings, { headers });
    expect((await saved.json())['network.extraCaCerts']).toBeNull();
    // 同一张证书包含另一个主机名，仍需单独确认。回到原站则沿用本次决定。
    const otherHost = new URL(target);
    otherHost.hostname = 'localhost';
    await address.fill(otherHost.href);
    await address.press('Enter');
    await expect(advanced).toBeVisible();
    await expect(address).toHaveValue(otherHost.href);
    await expect(browser.getByText('临时信任', { exact: true })).toHaveCount(0);
    expect(visits).toBe(1);
    await address.fill(target);
    await address.press('Enter');
    await expect(browser.getByRole('button', { name: '登录中心', exact: true })).toBeVisible();
    expect(visits).toBe(2);
    // 已经访问过的同一个站点换证后，不能沿用旧指纹。
    login.setSecureContext({ cert: replacement.certPem, key: replacement.keyPem });
    await browser.getByRole('button', { name: '刷新', exact: true }).click();
    await advanced.click();
    await expect(review).toContainText(new X509Certificate(replacement.certPem).fingerprint256);
    await expect(trust).toBeDisabled();
    expect(visits).toBe(2);
    await app.close();
    login.setSecureContext({ cert: first.certPem, key: first.keyPem });
    app = await launch();
    const afterRestart = await open();
    expect(visits).toBe(2);
    await afterRestart.advanced.click();
    const prompt = afterRestart.page.getByRole('dialog');
    await expect(prompt).toContainText(new X509Certificate(first.certPem).fingerprint256);
    // 用户核对指纹期间，服务器换成了同名的另一张证书。
    login.setSecureContext({ cert: replacement.certPem, key: replacement.keyPem });
    await prompt.getByRole('checkbox').check();
    await prompt.getByRole('button', { name: '信任并继续访问' }).click();
    await afterRestart.advanced.click();
    await expect(prompt).toContainText(new X509Certificate(replacement.certPem).fingerprint256);
    await expect(prompt.getByRole('button', { name: '信任并继续访问' })).toBeDisabled();
    // 新证书只覆盖 IP，不接受同一服务器的另一个主机名。
    await prompt.getByRole('button', { name: '取消' }).click();
    await afterRestart.address.fill(otherHost.href);
    await afterRestart.address.press('Enter');
    await expect(afterRestart.advanced).toHaveCount(0);
    await expect(afterRestart.browser.getByRole('alert')).toContainText('ERR_CERT_');
    expect(visits).toBe(2);
  } finally {
    await app.close();
    portal.close();
    login.close();
  }
});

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
