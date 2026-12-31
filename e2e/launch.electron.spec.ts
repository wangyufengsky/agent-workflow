import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createProjectOp,
  getProjectRuntimeCheckOp,
  type OperationContract,
  setStartupEnvironmentOp,
  startProjectRuntimeCheckOp,
  toOperationRequest,
  updateProjectOp,
} from '@aw/shared';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import type { z } from 'zod';
import { createRepo, git } from './helpers.ts';

// Electron smoke for CI on every platform (17 §4.1): the built app starts its backend, shows onboarding with the
// checks answered, and quits cleanly (main waits for the backend to stop opencode and exit). No opencode or model
// is needed; the full journey with them is J10. The window comes first with the opening animation, which a click
// skips (28 §5, D113).
async function launch(userDataDir: string, env?: Record<string, string>) {
  const executablePath = process.env.AW_E2E_EXECUTABLE_PATH;
  return await electron.launch({
    ...(env === undefined ? {} : { env }),
    ...(executablePath === undefined ? {} : { executablePath }),
    // 打包版会在 Playwright 加载脚本前初始化钥匙串。临时 HOME 不应弹出用户的登录授权框。
    args: [
      ...(executablePath === undefined ? ['apps/desktop'] : []),
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      `--user-data-dir=${userDataDir}`,
    ],
  });
}

test('构建后的应用启动后显示引导页并能正常退出', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'aw-e2e-launch-'));
  const app = await launch(userDataDir);
  // What main and the backend printed, kept for a failure: it is intermittent on CI only (07 §1).
  const output: string[] = [];
  app.process().stdout?.on('data', (chunk) => output.push(String(chunk)));
  app.process().stderr?.on('data', (chunk) => output.push(String(chunk)));
  const page = await app.firstWindow();
  try {
    await expect(page.getByRole('heading', { name: 'Everything is a Workflow.' })).toBeVisible();
    await page.mouse.click(10, 10);
    // 后端就绪后，启动画面才会导航到应用。界面断言从实际导航后开始。
    await page.waitForURL((url) => url.protocol === 'http:', { waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
    await expect(page.getByTestId('check-Git')).toContainText('已就绪');
    await expect(page.getByTestId('check-opencode')).toBeVisible();
    await expect(page.getByTestId('check-凭据存储')).toBeVisible();
    // The next start shows its window in the theme the renderer applied, before the backend is up (28 §5.3).
    const launchFile = join(userDataDir, 'launch.json');
    await expect.poll(() => existsSync(launchFile)).toBe(true);
    expect(JSON.parse(readFileSync(launchFile, 'utf8'))).toMatchObject({ intro: true });
    await page.goto(new URL('/?assistant=true', page.url()).href);
    const browser = page.getByRole('main').getByRole('link', { name: '浏览器' });
    await expect(browser).toBeVisible();
    const toolbar = page.getByRole('region', { name: '对话工具' });
    await expect(toolbar).toHaveCSS('-webkit-app-region', 'drag');
    await expect(browser).toHaveCSS('-webkit-app-region', 'no-drag');
    // 读 Electron 实际提供的标题栏几何尺寸，避免以浏览器模拟的按钮宽度代替 Linux 验收。
    const bounds = await browser.evaluate((el) => {
      const area = document.createElement('div');
      area.style.cssText = 'position:fixed;left:env(titlebar-area-x,0px);width:env(titlebar-area-width,100vw)';
      document.body.append(area);
      const end = area.getBoundingClientRect().right;
      area.remove();
      return { end, window: innerWidth, button: el.getBoundingClientRect().right };
    });
    if (process.platform !== 'darwin') expect(bounds.end).toBeLessThan(bounds.window);
    expect(bounds.button).toBeLessThanOrEqual(bounds.end);
  } catch (err) {
    // Written under the test's output directory, which CI uploads; each step bounded, a hung renderer included.
    const info = test.info();
    writeFileSync(info.outputPath('process-output.txt'), output.join(''));
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({
        url: w.webContents.getURL(),
        loading: w.webContents.isLoading(),
        crashed: w.webContents.isCrashed(),
        visible: w.isVisible(),
      })),
    );
    writeFileSync(info.outputPath('windows.json'), JSON.stringify(windows, null, 2));
    const logs = join(userDataDir, 'logs');
    for (const file of existsSync(logs) ? readdirSync(logs) : []) copyFileSync(join(logs, file), info.outputPath(file));
    // A screenshot that cannot be taken says the renderer is not painting: recorded, the original failure rethrown.
    await page
      .screenshot({ path: info.outputPath('page.png'), timeout: 5000 })
      .catch((e: unknown) => writeFileSync(info.outputPath('screenshot-error.txt'), String(e)));
    throw err;
  }

  await app.close();
});

test('退出时释放应用预连接，后端与桌面进程都能正常结束', async ({ request }) => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'aw-e2e-preconnect-'));
  const app = await launch(userDataDir);
  const child = app.process();
  const sockets = new Set<Socket>();
  const connected = Promise.withResolvers<void>();
  const errors: Error[] = [];
  let bytes = 0;
  let backendPort = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  // TCP 转发保留真实预连接；两端的 connect 事件提供跨平台屏障，不依赖 sleep 或 lsof。
  const proxy = createServer((incoming) => {
    const outgoing = createConnection({ host: '127.0.0.1', port: backendPort });
    for (const socket of [incoming, outgoing]) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', (error) => errors.push(error));
    }
    incoming.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
    outgoing.once('connect', () => connected.resolve());
  });
  async function closeApp(): Promise<void> {
    await app.close();
    closed = true;
  }
  try {
    const main = await app.firstWindow();
    await expect(main.getByRole('heading', { name: 'Everything is a Workflow.' })).toBeVisible();
    await main.mouse.click(10, 10);
    // 后端就绪后，启动画面才会导航到应用。界面断言从实际导航后开始。
    await main.waitForURL((url) => url.protocol === 'http:', { waitUntil: 'domcontentloaded' });
    await expect(main.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
    backendPort = Number(new URL(main.url()).port);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (address === null || typeof address === 'string') throw new Error('TCP proxy has no port');
    await app.evaluate(({ session }, port) => {
      session.defaultSession.preconnect({ url: `http://127.0.0.1:${port}`, numSockets: 1 });
    }, address.port);
    await connected.promise;
    // 这个空连接由后端负责关闭；桌面默认 session 无法替它关闭。
    const direct = createConnection(backendPort, '127.0.0.1');
    sockets.add(direct);
    await once(direct, 'connect');
    // connect 只确认本机 TCP 握手。新请求由同一监听端口在它之后接受，避免在空连接仍排队时退出。
    const ready = await request.get(new URL('/', main.url()).href, { headers: { Connection: 'close' } });
    await expect(ready).toBeOK();
    expect(direct.destroyed).toBe(false);
    const directClosed = once(direct, 'close');
    closing = closeApp();
    await expect.poll(() => closed).toBe(true);
    await closing;
    await directClosed;
    expect(child.exitCode).toBe(0);
    expect(bytes).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    // 旧代码会等到预连接关闭；断言失败也只清理本用例的 socket，随后走应用自己的退出流程。
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await (closing ?? app.close());
  }
});

test('启动环境变量在重启后传入项目命令，删除后恢复继承值', async ({ request }) => {
  test.setTimeout(120_000);
  const userDataDir = mkdtempSync(join(tmpdir(), 'aw-e2e-startup-env-'));
  const repoPath = createRepo();
  const literal = '开发 then $HOME = 42';
  writeFileSync(
    join(repoPath, 'verify.cjs'),
    [
      'const first = process.env.WORKFLOW_TEST_REGION;',
      'const second = process.env.WORKFLOW_TEST_EMPTY;',
      `if (first === ${JSON.stringify(literal)} && second === "") console.log("configured");`,
      'else if (first === "from-parent" && second === undefined) console.log("inherited");',
      'else process.exitCode = 1;',
    ].join('\n'),
  );
  git(repoPath, 'add', 'verify.cjs');
  git(repoPath, 'commit', '-qm', 'Add environment check');
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) inherited[key] = value;
  inherited.WORKFLOW_TEST_REGION = 'from-parent';
  delete inherited.WORKFLOW_TEST_EMPTY;
  const launchApp = () => launch(userDataDir, inherited);

  async function rendererApi(app: ElectronApplication) {
    const page = await app.firstWindow();
    await page.mouse.click(10, 10);
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 60_000 });
    const base = new URL(page.url()).origin;
    const token = await page.evaluate(() => window.aw?.apiToken);
    return async <I extends z.ZodObject, O extends z.ZodType>(
      op: OperationContract<I, O>,
      input: z.input<I>,
    ): Promise<z.output<O>> => {
      const { method, url, body } = toOperationRequest(op, input);
      const res = await request.fetch(base + url, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        data: body,
      });
      expect(res.ok(), `${method} ${url} returned ${res.status()}`).toBe(true);
      return op.output.parse(await res.json());
    };
  }
  let app = await launchApp();
  try {
    let call = await rendererApi(app);
    const project = await call(createProjectOp, { repoPath });
    const saved = await call(updateProjectOp, { id: project.id, checkCommand: 'node verify.cjs' });
    async function check(expected: string) {
      await call(startProjectRuntimeCheckOp, {
        id: project.id,
        branch: 'main',
        configVersion: saved.updatedAt,
        runCommand: true,
        runPreview: false,
      });
      await expect
        .poll(
          async () => {
            const result = await call(getProjectRuntimeCheckOp, { id: project.id });
            return result?.status === 'completed' ? result.command : null;
          },
          { timeout: 30_000 },
        )
        .toMatchObject({ status: 'passed', output: expect.stringContaining(expected) });
    }
    await call(setStartupEnvironmentOp, {
      items: [
        { name: 'WORKFLOW_TEST_REGION', value: literal, secret: false },
        { name: 'WORKFLOW_TEST_EMPTY', value: '', secret: false },
      ],
    });
    await check('inherited');
    await app.close();
    app = await launchApp();
    call = await rendererApi(app);
    await check('configured');
    await call(setStartupEnvironmentOp, { items: [] });
    await app.close();
    app = await launchApp();
    call = await rendererApi(app);
    await check('inherited');
  } finally {
    await app.close();
  }
});
