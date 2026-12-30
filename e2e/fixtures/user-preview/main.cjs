// 真实后端、renderer、preload 与 WebContentsView，使用 FakeOpencode，隔离系统凭据。
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, delimiter } = require('node:path');
const { app, BrowserWindow, ipcMain, session, utilityProcess } = require('electron');
const { serveBrowserRequests } = require('../../../apps/desktop/src/main/browser.ts');
const { createBrowserPrompts } = require('../../../apps/desktop/src/main/browser-prompts.ts');
const {
  browserRectSchema,
  browserWatchZoomSchema,
  credentialPortRequestSchema,
  personalBrowserActionSchema,
} = require('@aw/shared');

const dataDir = process.env.AW_PERSONAL_TEST_DIR ?? mkdtempSync(join(tmpdir(), 'aw-preview-electron-'));
app.setPath('userData', dataDir);
const token = 'e'.repeat(64);
let win;
let child;
let tabs;
let quitting = false;
globalThis.previewHarness = {
  token,
  dataDir,
  ready: app.whenReady().then(async () => {
    child = utilityProcess.fork(resolve('packages/server/src/main.ts'), [], {
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: 'development',
        AW_FAKE_OPENCODE: '1',
        AW_PORT: '0',
        AW_API_TOKEN: token,
        AW_DATA_DIR: dataDir,
        AW_LOG_LEVEL: 'warn',
        AW_WEB_DIR: resolve('apps/desktop/out/renderer'),
        PATH: `${resolve('e2e/fixtures/bin')}${delimiter}${process.env.PATH}`,
      },
    });
    tabs = serveBrowserRequests(child, {
      window: () => win ?? null,
      openExternal: () => {},
      prompts: createBrowserPrompts(() => win ?? null),
    });
    // 临时 userData 不隔离系统钥匙串。欢迎页查状态时也不能让预览测试弹出系统对话框。
    child.on('message', (message) => {
      const request = credentialPortRequestSchema.safeParse(message);
      if (!request.success) return;
      child.postMessage({
        type: 'credential.response',
        id: request.data.id,
        ok: false,
        error: 'System credentials are unavailable in preview tests',
      });
    });
    const port = await new Promise((resolve, reject) => {
      child.once('exit', (code) => reject(new Error(`Preview backend exited: ${code}`)));
      child.on('message', (message) => {
        if (message.type === 'ready') resolve(message.port);
      });
    });
    win = new BrowserWindow({
      width: 1280,
      height: 900,
      show: true,
      webPreferences: {
        preload: resolve('apps/desktop/out/preload/index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: [`--aw-api-token=${token}`, '--aw-app-version=test'],
      },
    });
    ipcMain.on('aw:browser-place', (_event, tabId, rect) =>
      tabs.place(tabId, browserRectSchema.nullable().parse(rect)),
    );
    ipcMain.on('aw:browser-personal', (_event, action) => tabs.personal(personalBrowserActionSchema.parse(action)));
    ipcMain.on('aw:browser-watch-zoom', (_event, tabId, zoom) =>
      tabs.setWatchZoom(tabId, browserWatchZoomSchema.parse(zoom)),
    );
    for (const action of ['back', 'forward', 'reload', 'openDevTools']) {
      ipcMain.on(`aw:browser-${action}`, (_event, tabId) => tabs[action](tabId));
    }
    const url = `http://127.0.0.1:${port}`;
    await win.loadURL(url);
    return url;
  }),
};
// 同桌面入口（17 §3.5）：窗口关闭后先释放应用的连接，再让后端回收网站与预览标签页。
app.on('will-quit', async (event) => {
  if (child === undefined) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  await session.defaultSession.closeAllConnections();
  child.once('exit', () => {
    child = undefined;
    tabs.closeAll();
    app.quit();
  });
  child.postMessage({ type: 'backend.shutdown' });
});
