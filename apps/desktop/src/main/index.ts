import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  APP_LICENSE,
  APP_SOURCE_URL,
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  browserRectSchema,
  browserWatchZoomSchema,
  type LaunchPreferences,
  LOCAL_EXCEL_DIR,
  personalBrowserActionSchema,
} from '@aw/shared';
import { splashBackground, splashHtml, titleBarOverlay } from '@aw/web/splash';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell, type WebPreferences } from 'electron';
import { type Backend, startBackend } from './backend.ts';
import { type BrowserPrompts, createBrowserPrompts } from './browser-prompts.ts';
import { createCompanionHost } from './companion.ts';
import { createDesktopShortcut, DEB_MENU_ENTRY } from './desktop-shortcut.ts';
import { serveExports } from './export.ts';
import { readLaunchPreferences, writeLaunchPreferences } from './launch.ts';
import { passwordStoreSwitch } from './password-store.ts';

/** In the user data directory: how the next start looks before the backend is up (28 §5.3). */
const LAUNCH_FILE = 'launch.json';

const isDev = process.env.ELECTRON_RENDERER_URL !== undefined;
/**
 * Windows and Linux hide the system title bar, which keeps its own colours whatever the theme, and draw the window
 * buttons over the header in the theme's colours; the header moves the window (17 §3.14). macOS keeps its title bar.
 */
const themedTitleBar = process.platform !== 'darwin';
let backend: Backend | undefined;
let startingBackend: Promise<Backend> | undefined;
let quitting = false;
let companion: ReturnType<typeof createCompanionHost> | undefined;

type Window = { win: BrowserWindow; webPreferences: WebPreferences };

/**
 * The window comes up at once, in the remembered theme's colour, showing the opening animation while the backend
 * starts (28 §5.2): the token it will use is made here, before the backend.
 */
function createWindow(apiToken: string, launch: LaunchPreferences): Window {
  const webPreferences = {
    preload: join(import.meta.dirname, '../preload/index.cjs'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    additionalArguments: [`--aw-api-token=${apiToken}`, `--aw-app-version=${app.getVersion()}`],
  };
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: splashBackground(launch),
    ...(themedTitleBar && { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(launch) }),
    webPreferences: {
      ...webPreferences,
      additionalArguments: [...webPreferences.additionalArguments, '--aw-main-window'],
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return { win, webPreferences };
}

/** The app itself, once the backend listens and the animation is done. */
async function openApp({ win, webPreferences }: Window, b: Backend, prompts: BrowserPrompts): Promise<void> {
  const url = process.env.ELECTRON_RENDERER_URL ?? `http://127.0.0.1:${b.port}/`;
  serveExports(url, webPreferences);
  companion = createCompanionHost(win, url, webPreferences, () => app.quit());
  // Never navigate the privileged window away from the app; open external links in the browser.
  win.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(url)) event.preventDefault();
  });
  // A reload starts the page over: nothing of it knows the user's tabs any more, so they close (29 §8.1).
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      b.browser.closeUserTabs();
      prompts.cancelAll();
    }
  });
  await win.loadURL(url);
}

/** The installed app on Linux puts itself on the desktop once (D191); a failure only loses the shortcut. */
function placeDesktopShortcut(): void {
  try {
    const shortcut = createDesktopShortcut({
      userData: app.getPath('userData'),
      desktop: app.getPath('desktop'),
      appImage: process.env.APPIMAGE,
      appIcon: join(app.getAppPath(), 'build/icon.png'),
      menuEntry: DEB_MENU_ENTRY,
    });
    if (shortcut === undefined) return;
    // GNOME's desktop icons launch an entry only once trusted; elsewhere there is no `gio` or nothing to trust.
    execFile('gio', ['set', shortcut, 'metadata::trusted', 'true'], (error) => {
      if (error !== null) console.warn('desktop shortcut not marked trusted', error.message);
    });
  } catch (e) {
    console.error('desktop shortcut failed', e);
  }
}

ipcMain.handle('aw:select-directory', async (_event, defaultPath: unknown) => {
  if (defaultPath !== undefined && typeof defaultPath !== 'string') throw new Error('Invalid default directory');
  const result = await dialog.showOpenDialog({
    ...(defaultPath === undefined ? {} : { defaultPath }),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
ipcMain.handle('aw:open-external', async (_e, url: string) => {
  if (!/^https?:\/\//.test(url)) throw new Error('Only http(s) URLs can be opened');
  await shell.openExternal(url);
});
ipcMain.handle('aw:reveal-in-finder', (_e, path: string) => shell.showItemInFolder(path));
// Opening runs whatever app the system picks, so only a file the assistant wrote (39 §8.2), whatever the renderer asks.
ipcMain.handle('aw:open-path', async (_e, path: string) => {
  const home = realpathSync(app.getPath('userData'));
  const file = realpathSync(path);
  const inside = (root: string) => {
    const part = relative(root, file);
    return part !== '' && !part.startsWith('..') && !isAbsolute(part);
  };
  const localExcel = file.toLowerCase().endsWith('.xlsx') && inside(join(home, LOCAL_EXCEL_DIR));
  if (!localExcel && !inside(join(home, ASSISTANT_DIR, ASSISTANT_FILES_DIR)))
    throw new Error('Only files the assistant wrote can be opened');
  const failure = await shell.openPath(file);
  if (failure !== '') throw new Error(failure);
});
// The user's browser tabs (29 §8.1): the renderer is a boundary, its arguments are parsed.
ipcMain.on('aw:browser-place', (_e, tabId: unknown, rect: unknown) =>
  backend?.browser.place(String(tabId), browserRectSchema.nullable().parse(rect)),
);
ipcMain.on('aw:browser-personal', (_e, action: unknown) =>
  backend?.browser.personal(personalBrowserActionSchema.parse(action)),
);
ipcMain.on('aw:browser-watch-zoom', (_e, tabId: unknown, zoom: unknown) =>
  backend?.browser.setWatchZoom(String(tabId), browserWatchZoomSchema.parse(zoom)),
);
for (const action of ['back', 'forward', 'reload', 'openDevTools'] as const) {
  ipcMain.on(`aw:browser-${action}`, (_e, tabId: unknown) => backend?.browser[action](String(tabId)));
}

// Chromium chooses its key store as it starts, so before `ready` (17 §3.6).
const passwordStore = passwordStoreSwitch(process.platform, process.env, app.commandLine.hasSwitch('password-store'));
if (passwordStore !== undefined) app.commandLine.appendSwitch('password-store', passwordStore);

app.setAboutPanelOptions({
  applicationName: 'Agent Workflow',
  applicationVersion: app.getVersion(),
  version: '',
  copyright: `${APP_LICENSE} · ${APP_SOURCE_URL}`,
});

// 多个 OpenCode 目录几乎同时初始化时，只能由一个桌面进程打开同一份用户数据。
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

app.whenReady().then(async () => {
  if (!primary) return;
  const launchFile = join(app.getPath('userData'), LAUNCH_FILE);
  const launch = readLaunchPreferences(launchFile, nativeTheme.shouldUseDarkColors);
  const apiToken = randomBytes(32).toString('hex');
  const window = createWindow(apiToken, launch);
  app.on('second-instance', () => {
    if (window.win.isDestroyed()) return;
    if (window.win.isMinimized()) window.win.restore();
    window.win.focus();
  });
  // Sent whenever the renderer applies a theme: the window buttons change with it.
  ipcMain.on('aw:launch-preferences', (_e, preferences: unknown) => {
    const applied = writeLaunchPreferences(launchFile, preferences);
    if (themedTitleBar) window.win.setTitleBarOverlay(titleBarOverlay(applied));
  });
  const prompts = createBrowserPrompts(() => window.win);
  if (process.platform === 'linux' && app.isPackaged) placeDesktopShortcut();
  // `window.splash` (28 §5): `done` once the animation ended or was skipped.
  const animated = window.win
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml(launch))}`)
    .then(() => window.win.webContents.executeJavaScript('window.splash.done'))
    .catch((error: unknown) => {
      if (!quitting) throw error;
    });
  try {
    startingBackend = startBackend(isDev, apiToken, {
      window: () => window.win,
      // Only web addresses reach the system browser (29 §5.4).
      openExternal: (url) => void shell.openExternal(url),
      prompts,
    });
    backend = await startingBackend;
  } catch (e) {
    if (quitting) return;
    console.error('backend failed to start', e);
    await animated;
    await window.win.webContents.executeJavaScript('window.splash.fail()');
    return;
  }
  await animated;
  if (quitting) return;
  await window.win.webContents.executeJavaScript('window.splash.leave()');
  if (quitting) return;
  await openApp(window, backend, prompts);
});

async function finishQuit(starting: Promise<Backend>): Promise<void> {
  const running = await starting.catch(() => undefined);
  if (running !== undefined) {
    // 窗口已关闭；先结束本应用默认会话的请求与预连接，避免后端等待 NetworkService 的空闲 socket。
    try {
      await session.defaultSession.closeAllConnections();
    } catch (error) {
      console.warn('failed to close desktop connections', error);
    }
    await running.stop();
    // The backend closed its own tabs as it stopped; what is left would keep Electron from exiting (B-04).
    running.browser.closeAll();
  }
  startingBackend = undefined;
  app.quit();
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => companion?.beforeQuit());
app.on('will-quit', (event) => {
  if (startingBackend === undefined) return;
  event.preventDefault();
  // 启动过程中退出、或连续请求退出，都必须等同一个后端回收完它的子进程。
  if (quitting) return;
  quitting = true;
  void finishQuit(startingBackend);
});
