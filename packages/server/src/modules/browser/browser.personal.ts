import { randomUUID } from 'node:crypto';
import {
  AppError,
  BROWSER_SNAPSHOT_MAX_CHARS,
  type BrowserNetwork,
  type BrowserPortEvent,
  BrowserTabKind,
  type bookmarkPersonalPageOp,
  type capturePersonalEvidenceOp,
  ErrorCode,
  PERSONAL_PARTITION,
  type PersonalDownload,
  type PersonalTab,
  personalSnapshotSchema,
  ServerEventType,
  type setPersonalAccessOp,
} from '@aw/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { DbExecutor } from '../../core/db/database.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import { createPersonalAccess, type PersonalDependencies, personalPolicy } from './browser.access.ts';
import { isolatedValue, isolatedWorld } from './browser.capture.ts';
import { personalEvidence } from './browser.evidence.ts';
import type { createFrontendPreview } from './browser.frontend.ts';
import type { BrowserHost } from './browser.host.ts';
import { redact, withoutCredentials } from './browser.redact.ts';
import { openTab, type Tab } from './browser.tab.ts';
import { personalPages as pages } from './browser.table.ts';

const navigationSchema = z.object({
  errorText: z.string().optional(),
  isDownload: z.boolean().optional(),
  loaderId: z.string().optional(),
});

/** 只读取页面文字，不读取输入值、HTML、存储、请求头或凭据。来源和内容取自同一次求值。 */
function captureText(selection: boolean): string {
  return `(() => {
    const text = ${selection ? 'String(window.getSelection())' : 'document.body.innerText'};
    return {
      url: location.origin + location.pathname,
      title: document.title,
      text: text.slice(0, ${BROWSER_SNAPSHOT_MAX_CHARS}),
      truncated: text.length > ${BROWSER_SNAPSHOT_MAX_CHARS}
    };
  })()`;
}

/** 实时地址用于导航，持久记录和快照标题去除凭据。 */
function savedPage(tab: PersonalTab) {
  return { url: withoutCredentials(tab.url), title: withoutCredentials(tab.title) };
}

export function createPersonalBrowser(
  host: BrowserHost,
  network: () => BrowserNetwork,
  integratedAuthServers: () => string[],
  db: DbExecutor,
  clock: Clock,
  events: EventBus,
  log: Logger,
  frontend: ReturnType<typeof createFrontendPreview>,
  deps: PersonalDependencies,
) {
  const tabs = new Map<string, PersonalTab>();
  const downloads = new Map<string, PersonalDownload>();
  // SSE 只作缓存失效提示，地址、标题和下载文件名不进入事件流。
  const changed = () => events.publish({ type: ServerEventType.PersonalBrowserUpdated, data: {} });

  const access = createPersonalAccess(deps, clock, changed);
  const live = new Map<string, { tab: Tab; evidence: ReturnType<typeof personalEvidence> }>();
  function current(tabId: string) {
    const item = live.get(tabId);
    if (!item) throw new AppError(ErrorCode.BrowserNotOpen, 'Personal tab is closed');
    return item;
  }
  function forget(tabId: string) {
    frontend.forget(tabId);
    live.get(tabId)?.tab.dispose();
    live.delete(tabId);
    tabs.delete(tabId);
    changed();
  }

  function get(tabId: string) {
    const tab = tabs.get(tabId);
    if (tab === undefined) throw new AppError(ErrorCode.BrowserNotOpen, 'Personal tab is closed');
    return tab;
  }

  function save(tab: PersonalTab, bookmarked: boolean) {
    const { url, title } = savedPage(tab);
    const at = clock.now();
    db.insert(pages)
      .values({ url, title, bookmarked, at })
      .onConflictDoUpdate({ target: [pages.bookmarked, pages.url], set: { title, at } })
      .run();
  }

  function receive(event: BrowserPortEvent) {
    access.receive(event);
    if (event.type === 'browser.cdpEvent') live.get(event.tabId)?.evidence.receive(event);
    if (event.type === 'browser.download') {
      downloads.set(event.download.id, event.download);
      changed();
    } else if (event.type === 'browser.gone' && tabs.has(event.tabId)) {
      forget(event.tabId);
    } else if (event.type === 'browser.personalTab') {
      const previous = tabs.get(event.tabId);
      if (previous === undefined) return;
      const { type: _type, visit, ...tab } = event;
      tabs.set(tab.tabId, tab);
      if (visit && tab.url !== '') save(tab, false);
      else if (tab.url !== '' && tab.title !== previous.title) {
        // 清空历史后迟到的标题事件不应把已经删除的记录重新插入。
        const { url, title } = savedPage(tab);
        db.update(pages)
          .set({ title })
          .where(and(eq(pages.url, url), eq(pages.bookmarked, false)))
          .run();
      }
      changed();
    }
  }

  async function close(tabId: string) {
    if (access.info()?.tabId === tabId) await access.revoke();
    await current(tabId).tab.close();
    forget(tabId);
  }

  async function snapshot(tabId: string, selection: boolean) {
    const { tab } = current(tabId);
    const result = personalSnapshotSchema.safeParse(
      await isolatedValue(tab, await isolatedWorld(tab), captureText(selection)),
    );
    if (!result.success) throw new AppError(ErrorCode.BrowserReadFailed, 'Page text unavailable');
    return { ...result.data, text: redact(result.data.text), title: redact(result.data.title) };
  }

  return {
    receive,
    access,
    current,
    changed,
    evidence(tabId: string) {
      const { tab, evidence } = current(tabId);
      return evidence.list(get(tabId).title, frontend.latestElement(tabId, tab));
    },
    async capture(input: z.infer<typeof capturePersonalEvidenceOp.input>) {
      const { tab, evidence } = current(input.tabId);
      evidence.ensure(input.documentId);
      const element = input.elementId ? await frontend.currentElement(tab, input.elementId) : undefined;
      const text = input.text ? await snapshot(input.tabId, input.text === 'selection') : undefined;
      const capture = await evidence.capture(input, get(input.tabId).title, element);
      return { ...capture, ...text };
    },
    search(tabId: string, conversationId: string, requestId: string) {
      const { workspace } = deps.assistantContext(conversationId);
      if (workspace?.status !== 'ready')
        throw new AppError(ErrorCode.StateTransitionInvalid, 'Choose a development workspace first');
      return current(tabId).evidence.search(workspace.directory, requestId);
    },
    setAccess({ tabId, change }: z.infer<typeof setPersonalAccessOp.input>) {
      const { tab } = current(tabId);
      return access.set(tab, change);
    },
    /** 返回最近打开且已加载 http(s) 页面的内置浏览器页签，供主会话直接读取或操作。 */
    activeTab(): Tab | undefined {
      const items = [...live.values()].reverse();
      return items.find(({ tab }) => URL.canParse(tab.url()) && /^https?:$/i.test(new URL(tab.url()).protocol))?.tab;
    },
    /** 返回最近打开的任意内置浏览器页签（含空白页签），供 `browser_open` 复用。 */
    anyTab(): Tab | undefined {
      return [...live.values()].at(-1)?.tab;
    },
    has: (tabId: string) => tabs.has(tabId),
    list: () => ({
      access: access.info(),
      tabs: [...tabs.values()].map((tab) => ({ ...tab, picking: frontend.isArmed(tab.tabId) })),
      downloads: [...downloads.values()].reverse(),
    }),
    async open() {
      const tabId = `personal:${randomUUID()}`;
      const tab = await openTab({
        host,
        clock,
        log,
        tabId,
        kind: BrowserTabKind.Site,
        partition: PERSONAL_PARTITION,
        userFacing: true,
        site: false,
        policy: personalPolicy,
        network: network(),
        integratedAuthServers: integratedAuthServers(),
      });
      live.set(tabId, { tab, evidence: personalEvidence(tab, clock) });
      tabs.set(tabId, {
        tabId,
        url: '',
        title: '',
        back: false,
        forward: false,
        loading: false,
        zoom: 1,
        detached: false,
        error: null,
      });
      changed();
      return { tabId };
    },
    /** 列出内置浏览器当前已打开的页签及当前会话的连接状态。 */
    listTabsForAssistant(conversationId: string) {
      const grant = access.info();
      return {
        tabs: [...tabs.values()].map((item) => {
          const liveUrl = live.get(item.tabId)?.tab.url() ?? item.url;
          return {
            tabId: item.tabId,
            url: liveUrl || item.url,
            title: item.title,
            loading: item.loading,
            attached: grant?.tabId === item.tabId && grant.conversationId === conversationId,
          };
        }),
        attachedTabId: grant?.conversationId === conversationId ? grant.tabId : null,
        manualTakeover: grant?.mode === 'manual',
      };
    },
    /** 主会话直接打开、新建或切换内置浏览器页签并等待页面稳定，供右侧工作台实时跟随。 */
    async openForAssistant(
      conversationId: string,
      input: { url?: string; tabId?: string; newTab?: boolean },
      signal: AbortSignal,
    ) {
      if (access.isManual()) {
        throw new AppError(ErrorCode.BrowserNotOpen, 'Return the browser to the assistant before navigating');
      }
      let tab: Tab | undefined;
      if (input.tabId !== undefined) {
        tab = current(input.tabId).tab;
      } else if (input.newTab === true) {
        const opened = await this.open();
        signal.throwIfAborted();
        if (access.isManual()) {
          throw new AppError(ErrorCode.BrowserNotOpen, 'Return the browser to the assistant before navigating');
        }
        tab = current(opened.tabId).tab;
      } else {
        tab = access.tabOf(conversationId) ?? [...live.values()].at(-1)?.tab;
        if (tab === undefined) {
          const opened = await this.open();
          signal.throwIfAborted();
          if (access.isManual()) {
            throw new AppError(ErrorCode.BrowserNotOpen, 'Return the browser to the assistant before navigating');
          }
          tab = current(opened.tabId).tab;
        }
      }
      // 跨会话或跨页签切换前先撤销旧归属，避免导航期间冲突或在快照后再清空元素引用。
      const existingGrant = access.info();
      if (existingGrant !== null && (existingGrant.tabId !== tab.tabId || !access.has(conversationId))) {
        await access.revoke();
        signal.throwIfAborted();
      }
      if (input.url !== undefined) {
        const previous = tab.documentVersion();
        const { errorText, isDownload, loaderId } = navigationSchema.parse(
          await tab.cdp('Page.navigate', { url: input.url }),
        );
        signal.throwIfAborted();
        if (errorText !== undefined && !isDownload) {
          throw new AppError(ErrorCode.BrowserReadFailed, 'Web page could not be opened', { reason: errorText });
        }
        if (loaderId !== undefined && !(await tab.waitForDocument(previous))) {
          throw new AppError(ErrorCode.BrowserReadFailed, 'Web page document did not commit');
        }
        signal.throwIfAborted();
      }
      const settled = await tab.settle();
      signal.throwIfAborted();
      // 先完成归属绑定再生成快照，保证返回的元素 ref 在新归属版本下立即可用于操作。
      await access.attach(tab, conversationId, 'read');
      signal.throwIfAborted();
      const version = tab.ownershipVersion();
      const snapshot = await tab.snapshot();
      signal.throwIfAborted();
      if (version !== tab.ownershipVersion() || !access.has(conversationId)) {
        throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access changed');
      }
      const meta = tabs.get(tab.tabId);
      if (meta !== undefined && (meta.url === '' || meta.url !== tab.url())) {
        tabs.set(tab.tabId, { ...meta, url: tab.url(), title: snapshot.title || meta.title });
      }
      changed();
      return {
        ...snapshot,
        settled,
        tab: BrowserTabKind.Site,
        tabId: tab.tabId,
        viewport: tab.viewport.preset,
        logs: tab.logs('open'),
      };
    },
    async navigate(tabId: string, url: string) {
      await access.beforeNavigation(current(tabId).tab, url);
      const { errorText, isDownload } = navigationSchema.parse(
        await host.request({ kind: 'cdp', tabId, method: 'Page.navigate', params: { url } }),
      );
      if (errorText !== undefined && !isDownload)
        throw new AppError(ErrorCode.BrowserReadFailed, 'Web page could not be opened', { reason: errorText });
    },
    snapshot,
    pages: (list: 'history' | 'bookmarks') =>
      db
        .select()
        .from(pages)
        .where(eq(pages.bookmarked, list === 'bookmarks'))
        .orderBy(desc(pages.at))
        .all(),
    bookmark(action: z.infer<typeof bookmarkPersonalPageOp.input>['action']) {
      if (action.kind === 'remove') {
        db.delete(pages)
          .where(and(eq(pages.bookmarked, true), eq(pages.url, action.url)))
          .run();
      } else {
        const tab = get(action.tabId);
        if (tab.url === '') throw new AppError(ErrorCode.ValidationFailed, 'A blank tab cannot be bookmarked');
        save(tab, true);
      }
      changed();
    },
    clearHistory() {
      db.delete(pages).where(eq(pages.bookmarked, false)).run();
      changed();
    },
    close,
    async closeAll() {
      await Promise.all([...tabs.keys()].map(close));
    },
  };
}
