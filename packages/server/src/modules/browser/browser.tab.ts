import {
  AppError,
  BROWSER_SETTLE_QUIET_MS,
  BROWSER_SETTLE_TIMEOUT_MS,
  BROWSER_SNAPSHOT_MAX_CHARS,
  type BrowserActionOutput,
  BrowserBlockReason,
  type BrowserNetwork,
  type BrowserPolicy,
  type BrowserTabKind,
  ErrorCode,
  PERSONAL_PARTITION,
  VIEWPORT_SIZES,
  type ViewportPreset,
} from '@aw/shared';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import type { BrowserHost } from './browser.host.ts';
import { createNetworkTracker } from './browser.settle.ts';
import { axNodeSchema, type ChildFrameSnapshot, formatSnapshot } from './browser.snapshot.ts';

export type ConsoleEntry = { level: 'error' | 'warning'; text: string; source: string | null };
export type ExceptionEntry = { message: string; source: string | null };
export type RequestEntry = {
  method: string;
  url: string;
  status: number | null;
  resourceType: string;
  error: string | null;
  blocked: BrowserBlockReason | null;
};

/** CDP event params the tab reads; they come from the browser, so they are parsed (06 §1). */
const frameNavigatedSchema = z.object({
  frame: z.object({
    id: z.string(),
    url: z.string(),
    urlFragment: z.string().optional(),
    parentId: z.string().optional(),
  }),
});
const sameDocumentSchema = z.object({ frameId: z.string(), url: z.string() });
const frameStartedNavigatingSchema = z.object({ frameId: z.string(), navigationType: z.string() });
const dialogSchema = z.object({ type: z.string(), message: z.string() });
const exceptionSchema = z.object({
  exceptionDetails: z.object({
    text: z.string(),
    url: z.string().optional(),
    exception: z.object({ description: z.string().optional() }).optional(),
  }),
});
const consoleSchema = z.object({
  type: z.string(),
  args: z.array(z.object({ value: z.unknown().optional(), description: z.string().optional() })),
  stackTrace: z.object({ callFrames: z.array(z.object({ url: z.string() })) }).optional(),
});
const requestSentSchema = z.object({
  requestId: z.string(),
  frameId: z.string().optional(),
  type: z.string().optional(),
  request: z.object({ url: z.string(), method: z.string() }),
});
const responseSchema = z.object({ requestId: z.string(), response: z.object({ status: z.number() }) });
const loadingFailedSchema = z.object({ requestId: z.string(), errorText: z.string() });
const loadingFinishedSchema = z.object({ requestId: z.string() });
const evaluateSchema = z.object({ result: z.object({ value: z.unknown().optional() }) });
type FrameTreeNode = {
  frame: { id: string; url: string; name?: string | undefined };
  childFrames?: FrameTreeNode[] | undefined;
};
const frameTreeNodeSchema: z.ZodType<FrameTreeNode> = z.lazy(() =>
  z.object({
    frame: z.object({ id: z.string(), url: z.string(), name: z.string().optional() }),
    childFrames: z.array(frameTreeNodeSchema).optional(),
  }),
);
const frameTreeSchema = z.object({ frameTree: frameTreeNodeSchema });
const MAX_CHILD_FRAMES = 6;

function collectChildFrames(root: FrameTreeNode): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  const visit = (children: readonly FrameTreeNode[] | undefined) => {
    for (const child of children ?? []) {
      if (out.length >= MAX_CHILD_FRAMES) return;
      const rawUrl = child.frame.url;
      if (rawUrl !== '' && rawUrl !== 'about:blank') {
        const label =
          child.frame.name && child.frame.name.trim() !== ''
            ? child.frame.name.trim()
            : URL.canParse(rawUrl)
              ? new URL(rawUrl).pathname || rawUrl
              : rawUrl;
        out.push({ id: child.frame.id, label });
      }
      visit(child.childFrames);
    }
  };
  visit(root.childFrames);
  return out;
}

/** Removed from websites' pages for the AI: write channels the request filter cannot see (29 §5.4). */
export const NO_REALTIME =
  'delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection; delete window.WebTransport;';

/** Resolves when the page has had no DOM change for `quiet` ms, false after `timeout` ms (page-side timers). */
const DOM_QUIET = (quiet: number, timeout: number) => `new Promise((resolve) => {
  let timer = setTimeout(done, ${quiet});
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${quiet}); });
  const limit = setTimeout(() => { observer.disconnect(); clearTimeout(timer); resolve(false); }, ${timeout});
  function done() { observer.disconnect(); clearTimeout(limit); resolve(true); }
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
})`;

export type TabInput = {
  host: BrowserHost;
  clock: Clock;
  log: Logger;
  tabId: string;
  kind: BrowserTabKind;
  partition: string;
  policy: BrowserPolicy;
  /** Servers the partition logs in to with the user's system login (29 §5.4): the websites' partition's only. */
  integratedAuthServers: string[];
  network: BrowserNetwork;
  /** Websites lose their realtime write channels (29 §5.4). */
  site: boolean;
  /** The user's own tab, placed on the window by the renderer (29 §8.1): sized by its place, files can be chosen. */
  userFacing?: boolean;
  caseSession?: boolean;
  /** 短期读取的整体截止也覆盖初始化；迟到的宿主资源必须立即释放。 */
  signal?: AbortSignal;
};

/**
 * One browser tab (29 §5.3): its page's refs, logs and network, and what changed since the action began (navigation,
 * dialogs, blocked writes, new errors) for the action's result.
 */
export async function openTab({
  host,
  clock,
  log,
  tabId,
  kind,
  partition,
  policy,
  integratedAuthServers,
  network: partitionNetwork,
  site,
  userFacing = false,
  caseSession = false,
  signal,
}: TabInput) {
  const viewport: { preset: ViewportPreset } = { preset: 'desktop' };
  let manual = false;
  let ownership = 0;
  let refs = new Map<string, number>();
  const consoleEntries: ConsoleEntry[] = [];
  const exceptions: ExceptionEntry[] = [];
  const requests = new Map<string, RequestEntry>();
  const blockedUrls = new Map<string, BrowserBlockReason>();
  const network = createNetworkTracker(clock, BROWSER_SETTLE_QUIET_MS);
  let logCursor = { console: 0, exceptions: 0, requests: 0 };
  const since = {
    navigated: false,
    dialog: null as string | null,
    blockedWrites: [] as string[],
    blockedRequests: [] as Array<{ url: string; method: string }>,
    loaded: true,
    /** A website that asked for a client certificate, which this tab never gives (29 §5.4). */
    certificateAsked: null as string | null,
  };
  let mark = { console: 0, exceptions: 0, failed: 0 };
  /** Where this action's entries start, for the facts of one page (a page check, 29 §7.2). */
  let start = { console: 0, exceptions: 0, requests: 0 };
  /** The main frame and its address, and where its current document's entries start (the user's counts, 29 §8.1). */
  let mainFrame: string | null = null;
  let url = '';
  let documentUrl = '';
  let page = { console: 0, exceptions: 0, requests: 0 };
  /** Main-frame navigations that replace the document: started, and committed (29 §5.5). */
  const navigations = { started: 0, committed: 0 };
  /** Told when the main frame commits or loads; `cancelWait` ends a wait on that early (the tab is disposed). */
  let mainFrameEvent = () => {};
  let cancelWait = () => {};
  /** Told when the page's address or its error counts change. */
  let changed = () => {};

  const personal = partition === PERSONAL_PARTITION;
  const cdp = (method: string, params?: Record<string, unknown>) =>
    host.request({ kind: 'cdp', tabId, method, params });
  const failedRequests = () => [...requests.values()].filter((r) => r.error !== null || (r.status ?? 0) >= 400);
  const consoleErrors = () => consoleEntries.filter((e) => e.level === 'error').length;

  function onCdp(method: string, params: unknown): void {
    switch (method) {
      case 'Page.frameNavigated': {
        const { frame } = frameNavigatedSchema.parse(params);
        if (frame.parentId !== undefined) return;
        mainFrame = frame.id;
        if (personal) {
          exceptions.length = 0;
          consoleEntries.length = 0;
          blockedUrls.clear();
          for (const [id, item] of requests)
            if (item.resourceType !== 'Document' || item.url !== frame.url) requests.delete(id);
          page = { console: 0, exceptions: 0, requests: 0 };
          mark = { console: 0, exceptions: 0, failed: 0 };
        }
        documentUrl = frame.url;
        url = documentUrl + (frame.urlFragment ?? '');
        // Refs name nodes of the page that was left (29 §5.5).
        refs = new Map();
        since.navigated = true;
        since.loaded = false;
        navigations.committed++;
        changed();
        mainFrameEvent();
        return;
      }
      case 'Page.navigatedWithinDocument': {
        const route = sameDocumentSchema.parse(params);
        if (route.frameId !== mainFrame || route.url === url) return;
        url = route.url;
        refs = new Map();
        since.navigated = true;
        changed();
        return;
      }
      case 'Page.frameStartedNavigating': {
        const { frameId, navigationType } = frameStartedNavigatingSchema.parse(params);
        if (frameId !== mainFrame || navigationType === 'sameDocument' || navigationType === 'historySameDocument') {
          return;
        }
        navigations.started++;
        return;
      }
      case 'Page.loadEventFired':
        since.loaded = true;
        mainFrameEvent();
        return;
      case 'Page.javascriptDialogOpening': {
        // 用户自己操作的页面由用户处理对话框，读取页面不能替用户点确认。
        if (userFacing || manual) return;
        const { type, message } = dialogSchema.parse(params);
        // An unanswered dialog freezes the page: alert and confirm are accepted, prompt dismissed (29 §5.5).
        const accept = type !== 'prompt';
        since.dialog = `页面弹出${type}「${message}」，已${accept ? '点确定' : '取消'}`;
        // The page may have closed the dialog itself meanwhile; nothing then waits for the answer.
        cdp('Page.handleJavaScriptDialog', { accept }).catch((err: unknown) =>
          log.warn({ err, tabId }, 'browser dialog answer failed'),
        );
        return;
      }
      case 'Runtime.exceptionThrown': {
        const { exceptionDetails: d } = exceptionSchema.parse(params);
        if (personal && exceptions.length >= 250) exceptions.shift();
        exceptions.push({ message: d.exception?.description ?? d.text, source: d.url ?? null });
        changed();
        return;
      }
      case 'Runtime.consoleAPICalled': {
        const { type, args, stackTrace } = consoleSchema.parse(params);
        if (type !== 'error' && type !== 'warning') return;
        const text = args
          .map((a) => (typeof a.value === 'string' ? a.value : (a.description ?? String(a.value))))
          .join(' ');
        if (personal && consoleEntries.length >= 250) consoleEntries.shift();
        consoleEntries.push({ level: type, text, source: stackTrace?.callFrames[0]?.url ?? null });
        if (type === 'error') changed();
        return;
      }
      case 'Network.requestWillBeSent': {
        const { requestId, frameId, type, request } = requestSentSchema.parse(params);
        // A new document of the main frame starts its page's counts, its own request included.
        if (type === 'Document' && frameId === mainFrame && !requests.has(requestId)) {
          page = { console: consoleEntries.length, exceptions: exceptions.length, requests: requests.size };
        }
        if (personal && requests.size >= 250) {
          const first = requests.keys().next();
          if (!first.done) requests.delete(first.value);
        }
        requests.set(requestId, {
          method: request.method,
          url: request.url,
          status: null,
          resourceType: type ?? 'Other',
          error: null,
          blocked: null,
        });
        network.onEvent(method, { requestId, ...(type === undefined ? {} : { type }) });
        return;
      }
      case 'Network.responseReceived': {
        const { requestId, response } = responseSchema.parse(params);
        const entry = requests.get(requestId);
        if (entry !== undefined) entry.status = response.status;
        if (response.status >= 400) changed();
        return;
      }
      case 'Network.loadingFinished':
        network.onEvent(method, loadingFinishedSchema.parse(params));
        return;
      case 'Network.loadingFailed': {
        const { requestId, errorText } = loadingFailedSchema.parse(params);
        const entry = requests.get(requestId);
        if (entry !== undefined) {
          entry.error = errorText;
          entry.blocked = blockedUrls.get(entry.url) ?? null;
        }
        network.onEvent(method, { requestId });
        changed();
        return;
      }
    }
  }

  const unsubscribe = host.onEvent((event) => {
    if (event.type === 'browser.unownedBlocked' || event.tabId !== tabId) return;
    if (event.type === 'browser.cdpEvent') onCdp(event.method, event.params);
    // A certificate is asked for in the TLS handshake, of `host:port`: the website's address is its https origin.
    else if (event.type === 'browser.certificateRefused')
      since.certificateAsked = new URL(`https://${event.host}/`).href;
    else if (event.type === 'browser.blocked') {
      if (!personal) blockedUrls.set(event.url, event.reason);
      if (since.blockedRequests.length < 50) since.blockedRequests.push({ url: event.url, method: event.method });
      if (event.reason === BrowserBlockReason.ReadOnly) {
        since.blockedWrites.push(`${event.method} ${new URL(event.url).pathname}`);
      }
    }
  });

  async function initialize(): Promise<void> {
    for (const domain of ['Page', 'Runtime', 'Network', 'DOM', 'Accessibility']) {
      await cdp(`${domain}.enable`);
      signal?.throwIfAborted();
    }
    // File choosers would open a dialog nobody answers (29 §5.4); the user answers their own.
    if (!userFacing) await cdp('Page.setInterceptFileChooserDialog', { enabled: true });
    signal?.throwIfAborted();
    if (site || policy.automation !== undefined)
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_REALTIME });
    signal?.throwIfAborted();
  }

  let opened = false;
  let removeAbortListener = () => {};
  try {
    signal?.throwIfAborted();
    await host.request({
      kind: 'open',
      tabId,
      partition,
      userFacing,
      ...(caseSession ? { caseSession } : {}),
      viewport: userFacing ? null : VIEWPORT_SIZES.desktop,
      policy,
      integratedAuthServers,
      network: partitionNetwork,
    });
    opened = true;
    signal?.throwIfAborted();
    if (signal === undefined) await initialize();
    else {
      // 初始化中的 CDP 也可能不回应；截止要立即进入清理，不能只在下一次 await 后检查。
      const aborted = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener('abort', onAbort);
      });
      await Promise.race([initialize(), aborted]);
    }
  } catch (err) {
    unsubscribe();
    network.close();
    if (opened) await host.request({ kind: 'close', tabId });
    throw err;
  } finally {
    removeAbortListener();
  }

  /** Resolves true once `ready()` holds, checked as the main frame commits and loads; false at `deadline`. */
  function mainFrameReaches(ready: () => boolean, deadline: number): Promise<boolean> {
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (reached: boolean) => {
        cancel();
        mainFrameEvent = () => {};
        cancelWait = () => {};
        resolve(reached);
      };
      const cancel = clock.schedule(Math.max(0, deadline - clock.now()), () => finish(false));
      mainFrameEvent = () => {
        if (ready()) finish(true);
      };
      cancelWait = () => finish(false);
    });
  }

  async function evaluate(expression: string): Promise<unknown> {
    const { result } = evaluateSchema.parse(
      await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
    );
    return result.value;
  }

  const tab = {
    tabId,
    kind,
    viewport,
    cdp,
    evaluate,
    indicate(target: { x: number; y: number; width: number; height: number } | null) {
      if (!userFacing && !caseSession) return;
      // 按宿主端口顺序先发指示再发输入。宿主切页或关闭不会让真实输入等待动画。
      void host
        .request({ kind: 'indicate', tabId, target })
        .catch((err: unknown) => log.warn({ err }, 'could not display browser action'));
    },
    ownershipVersion: () => ownership,
    changeOwnership(): void {
      ownership += 1;
      refs.clear();
    },
    registerCaseRef(node: number): string {
      const ref = 'case-target';
      refs.set(ref, node);
      return ref;
    },
    refOf(ref: string): number {
      const node = refs.get(ref);
      if (node === undefined) {
        throw new AppError(ErrorCode.BrowserRefStale, `No element ${ref} on the current page`, { ref });
      }
      return node;
    },

    /** Starts an action: its result reports what happens from here. */
    begin(): void {
      since.navigated = false;
      since.dialog = null;
      since.blockedWrites = [];
      since.blockedRequests = [];
      since.certificateAsked = null;
      mark = { console: consoleErrors(), exceptions: exceptions.length, failed: failedRequests().length };
      start = { console: consoleEntries.length, exceptions: exceptions.length, requests: requests.size };
    },

    blockedDuringAction: () => [...since.blockedRequests],

    /** The main frame's address (empty before the first navigation). */
    url: () => url,

    /**
     * The address that asked this tab for credentials only the user gives, in their own tab (29 §5.4): the current
     * document answered 401 / 407 (HTTP authentication, a proxy's), or a website asked for a client certificate since
     * the action began. Null when nothing asked.
     */
    credentialsAsked(): string | null {
      if (since.certificateAsked !== null) return since.certificateAsked;
      const document = [...requests.values()].findLast((r) => r.resourceType === 'Document' && r.url === documentUrl);
      return document?.status === 401 || document?.status === 407 ? url : null;
    },

    /** Console errors (uncaught exceptions included) and failed requests of the current document (29 §8.1). */
    pageCounts(): { consoleErrors: number; failedRequests: number } {
      const logs = tab.pageLogs();
      return { consoleErrors: logs.errors.length, failedRequests: logs.requests.length };
    },

    /** The current document's console errors with its uncaught exceptions, and its failed requests (29 §8.1). */
    pageLogs(): { errors: ExceptionEntry[]; requests: RequestEntry[] } {
      return {
        errors: [
          ...consoleEntries
            .slice(page.console)
            .filter((e) => e.level === 'error')
            .map((e) => ({ message: e.text, source: e.source })),
          ...exceptions.slice(page.exceptions),
        ],
        requests: [...requests.values()].slice(page.requests).filter((r) => r.error !== null || (r.status ?? 0) >= 400),
      };
    },

    documentVersion: () => navigations.committed,
    waitForDocument: (previous: number) =>
      mainFrameReaches(() => navigations.committed > previous, clock.now() + BROWSER_SETTLE_TIMEOUT_MS),

    onChange(listener: () => void): void {
      changed = listener;
    },

    /** What the page did since `begin`: its console, uncaught exceptions and every request in order. */
    facts(): { console: ConsoleEntry[]; exceptions: ExceptionEntry[]; requests: RequestEntry[] } {
      return {
        console: consoleEntries.slice(start.console),
        exceptions: exceptions.slice(start.exceptions),
        requests: [...requests.values()].slice(start.requests),
      };
    },

    /** The page loaded (when it navigated), then network and DOM quiet; false when that took too long (29 §5.5). */
    async settle(): Promise<boolean> {
      const deadline = clock.now() + BROWSER_SETTLE_TIMEOUT_MS;
      for (;;) {
        if (!(await mainFrameReaches(() => since.loaded, deadline))) return false;
        const before = { ...navigations };
        const left = Math.max(0, deadline - clock.now());
        try {
          const [networkQuiet, domQuiet] = await Promise.all([
            network.whenQuiet(left),
            evaluate(DOM_QUIET(BROWSER_SETTLE_QUIET_MS, left)),
          ]);
          return networkQuiet && domQuiet === true;
        } catch (err) {
          // The DOM check runs in the document it reached. A navigation that starts after that (the action's, late,
          // like Electron's `window.open` → `loadURL`, or the page's own) and commits fails the check with "Inspected
          // target navigated or closed", just before the new document's Page.frameNavigated. That new document is
          // what the action led to: wait for it to commit and load, then check it.
          if (navigations.started === before.started) throw err;
          if (!(await mainFrameReaches(() => navigations.committed > before.committed, deadline))) return false;
        }
      }
    },

    async snapshot(): Promise<{ url: string; title: string; page: string }> {
      const { nodes } = z.object({ nodes: z.array(axNodeSchema) }).parse(await cdp('Accessibility.getFullAXTree'));
      const location = z
        .object({ url: z.string(), title: z.string() })
        .parse(await evaluate('({ url: location.href, title: document.title })'));
      const childFrames: ChildFrameSnapshot[] = [];
      const frameTree = frameTreeSchema.safeParse(await cdp('Page.getFrameTree').catch(() => null));
      if (frameTree.success) {
        for (const frame of collectChildFrames(frameTree.data.frameTree)) {
          const childRaw = await cdp('Accessibility.getFullAXTree', { frameId: frame.id }).catch(() => null);
          const parsed = z.object({ nodes: z.array(axNodeSchema) }).safeParse(childRaw);
          if (!parsed.success || parsed.data.nodes.length === 0) continue;
          childFrames.push({ label: frame.label, nodes: parsed.data.nodes });
        }
      }
      const formatted = formatSnapshot(nodes, BROWSER_SNAPSHOT_MAX_CHARS, childFrames);
      refs = formatted.refs;
      const { width, height } = VIEWPORT_SIZES[viewport.preset];
      const header = `页面 ${new URL(location.url).pathname} · ${location.title} · ${viewport.preset} ${width}×${height} · 控制台错误 ${consoleErrors()} · 失败请求 ${failedRequests().length}`;
      return { ...location, page: `${header}\n${formatted.text}` };
    },

    /** The result of an action (29 §6): what happened since `begin`, and the page now. */
    async result(settled: boolean): Promise<Omit<BrowserActionOutput, 'frame'>> {
      return {
        ...(await tab.snapshot()),
        tab: kind,
        navigated: since.navigated,
        settled,
        dialog: since.dialog,
        blockedWrites: [...since.blockedWrites],
        newErrors: {
          console: consoleErrors() - mark.console,
          exceptions: exceptions.length - mark.exceptions,
          requests: failedRequests().length - mark.failed,
        },
      };
    },

    /** Console errors and warnings, exceptions and failed requests; `last`: only what is new since the last call. */
    logs(range: 'open' | 'last') {
      const failed = failedRequests();
      const from = range === 'open' ? { console: 0, exceptions: 0, requests: 0 } : logCursor;
      logCursor = { console: consoleEntries.length, exceptions: exceptions.length, requests: failed.length };
      return {
        console: consoleEntries.slice(from.console),
        exceptions: exceptions.slice(from.exceptions),
        requests: failed.slice(from.requests),
      };
    },

    async setPolicy(next: BrowserPolicy) {
      await host.request({ kind: 'setPolicy', tabId, policy: next });
      manual = next.automation?.manual === true;
    },

    /** Stops listening; the host's tab is already gone (closed by main, 29 §8.1). */
    dispose(): void {
      cancelWait();
      network.close();
      unsubscribe();
    },

    async close(): Promise<void> {
      tab.dispose();
      await host.request({ kind: 'close', tabId });
    },
  };
  return tab;
}

export type Tab = Awaited<ReturnType<typeof openTab>>;
