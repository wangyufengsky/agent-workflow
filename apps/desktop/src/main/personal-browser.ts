import { randomUUID } from 'node:crypto';
import type { BrowserPortEvent } from '@aw/shared';
import { BaseWindow, type DownloadItem, type WebContentsView } from 'electron';

type Emit = (event: BrowserPortEvent) => void;

/** 独立窗口仅承载原来的网页视图，无应用 renderer、preload 或第二份登录态。 */
export function createPersonalView(tabId: string, view: WebContentsView, emit: Emit) {
  const contents = view.webContents;
  let detached: BaseWindow | null = null;
  let error: string | null = null;

  function report(visit = false) {
    const url = contents.getURL();
    const history = contents.navigationHistory;
    const back = history.canGoBack() && history.getEntryAtIndex(history.getActiveIndex() - 1).url !== 'about:blank';
    emit({
      type: 'browser.personalTab',
      tabId,
      visit,
      url: /^https?:\/\//i.test(url) ? url : '',
      title: contents.getTitle(),
      back,
      forward: history.canGoForward(),
      loading: contents.isLoadingMainFrame(),
      detached: detached !== null,
      zoom: contents.getZoomFactor(),
      error,
    });
    detached?.setTitle(contents.getTitle() || url);
  }

  contents.on('did-start-loading', () => {
    error = null;
    report();
  });
  contents.on('did-navigate', () => report(true));
  contents.on('did-navigate-in-page', (_event, _url, main) => {
    if (main) report(true);
  });
  contents.on('did-stop-loading', () => report());
  contents.on('page-title-updated', () => report());
  contents.on('did-fail-load', (_event, code, reason, _url, main) => {
    // ERR_ABORTED 也用于正常下载和用户主动切换页面。
    if (!main || code === -3) return;
    error = reason;
    report();
  });
  contents.on('will-redirect', (details) => {
    if (details.isMainFrame && !/^https?:\/\//i.test(details.url)) details.preventDefault();
  });

  function detach() {
    const win = new BaseWindow({ width: 1024, height: 760 });
    detached = win;
    win.contentView.addChildView(view);
    const resize = () => {
      const { width, height } = win.getContentBounds();
      view.setBounds({ x: 0, y: 0, width, height });
    };
    resize();
    win.on('resize', resize);
    win.once('close', () => {
      win.contentView.removeChildView(view);
      detached = null;
      report();
    });
    contents.focus();
    report();
  }

  return {
    isDetached: () => detached !== null,
    window: () => detached,
    attach: () => detached?.close(),
    detach,
    report,
  };
}

/** 只有个人分区的下载能进入系统保存对话框。保存地址由用户选择，正文不经过后端。 */
export function createPersonalDownloads(emit: Emit) {
  const active = new Map<string, DownloadItem>();
  return {
    start(tabId: string, item: DownloadItem) {
      const id = randomUUID();
      const name = item.getFilename();
      active.set(id, item);
      function report() {
        const state = item.getState();
        emit({
          type: 'browser.download',
          tabId,
          download: {
            id,
            name,
            state,
            received: item.getReceivedBytes(),
            total: item.getTotalBytes(),
            path: state === 'completed' ? item.getSavePath() : null,
          },
        });
      }
      item.on('updated', report);
      item.once('done', () => {
        active.delete(id);
        report();
      });
      report();
    },
    cancel: (id: string) => active.get(id)?.cancel(),
  };
}
