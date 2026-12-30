import { randomUUID } from 'node:crypto';
import { BROWSER_UNTRUSTED_ISSUER, type BrowserPortEvent, type SiteCertificate } from '@aw/shared';
import { BaseWindow, type Certificate, type DownloadItem, type WebContentsView } from 'electron';
import { reviewableCertificate } from './browser-network.ts';

type Emit = (event: BrowserPortEvent) => void;

/** 独立窗口仅承载原来的网页视图，无应用 renderer、preload 或第二份登录态。 */
export function createPersonalView(tabId: string, view: WebContentsView, emit: Emit, sitePins: Map<string, string>) {
  const contents = view.webContents;
  let detached: BaseWindow | null = null;
  let error: string | null = null;
  let pending: { origin: string; certificate: SiteCertificate } | undefined;

  // 每次握手都以当前服务器出示的证书为准。只核对叶证书指纹，不将它当作签发其他证书的 CA。
  function verifySite(site: URL, certificate: Certificate) {
    const leaf = reviewableCertificate(certificate, site.hostname, new Date());
    if (!leaf) return false;
    if (sitePins.get(site.hostname) === leaf.fingerprint256) return true;
    pending = {
      origin: site.origin,
      certificate: {
        id: randomUUID(),
        issuer: certificate.issuerName || leaf.issuer,
        fingerprint256: leaf.fingerprint256,
        expiresAt: leaf.validToDate.getTime(),
      },
    };
    return false;
  }

  function currentCertificate(site: URL | null) {
    if (!site || error !== BROWSER_UNTRUSTED_ISSUER || pending?.origin !== site.origin) return;
    return pending.certificate;
  }

  function trustCertificate(id: string) {
    const site = URL.parse(contents.getURL());
    if (!site) return;
    const certificate = currentCertificate(site);
    if (!certificate || certificate.id !== id) return;
    pending = undefined;
    sitePins.set(site.hostname, certificate.fingerprint256);
    contents.reload();
  }

  function report(visit = false) {
    const url = contents.getURL();
    const site = URL.parse(url);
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
      siteCertificate: currentCertificate(site),
      temporaryTrust: error === null && site?.protocol === 'https:' && sitePins.has(site.hostname),
    });
    detached?.setTitle(contents.getTitle() || url);
  }

  contents.on('did-start-loading', () => {
    pending = undefined;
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
    verifySite,
    trustCertificate,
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
