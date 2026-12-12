import { randomUUID } from 'node:crypto';
import {
  AppError,
  BROWSER_SNAPSHOT_MAX_CHARS,
  type BrowserNetwork,
  type BrowserPortEvent,
  type bookmarkPersonalPageOp,
  ErrorCode,
  PERSONAL_PARTITION,
  type PersonalDownload,
  type PersonalTab,
  personalSnapshotSchema,
  ServerEventType,
  SiteAccess,
} from '@aw/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { DbExecutor } from '../../core/db/database.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { BrowserHost } from './browser.host.ts';
import { personalPages as pages } from './browser.table.ts';

const navigationSchema = z.object({ errorText: z.string().optional(), isDownload: z.boolean().optional() });
const snapshotSchema = z.object({ result: z.object({ value: personalSnapshotSchema }) });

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

/** 标题也可能是省略协议的地址或上一页地址。分别处理查询、OAuth 片段及 #/路由?查询。 */
function withoutCredentials(text: string) {
  return text
    .replace(/(https?:\/\/)[^/?#\s@]*@/gi, '$1')
    .replace(/([?#])([^?#\s]+)/g, (match: string, prefix: string, query: string) => {
      if (!query.includes('=')) return match;
      const params = new URLSearchParams(query);
      const keys = [...params.keys()];
      // 单独的 state 常用于筛选，只有与授权码或令牌一起出现才属于登录回跳。
      const oauth = keys.some((key) => /^(?:code|access_token|id_token)$/i.test(key));
      for (const key of keys) {
        if (
          /(?:token|password|secret|api[_-]?key|signature|^(?:authorization|sessionid|code|sig)$)/i.test(key) ||
          (oauth && /^state$/i.test(key))
        )
          params.delete(key);
      }
      if (params.size === keys.length) return match;
      return params.size === 0 ? '' : prefix + params.toString();
    });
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
) {
  const tabs = new Map<string, PersonalTab>();
  const downloads = new Map<string, PersonalDownload>();
  // SSE 只作缓存失效提示，地址、标题和下载文件名不进入事件流。
  const changed = () => events.publish({ type: ServerEventType.PersonalBrowserUpdated, data: {} });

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
    if (event.type === 'browser.download') {
      downloads.set(event.download.id, event.download);
      changed();
    } else if (event.type === 'browser.gone' && tabs.delete(event.tabId)) {
      changed();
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
    await host.request({ kind: 'close', tabId });
    tabs.delete(tabId);
    changed();
  }

  return {
    receive,
    has: (tabId: string) => tabs.has(tabId),
    list: () => ({ tabs: [...tabs.values()], downloads: [...downloads.values()].reverse() }),
    async open() {
      const tabId = `personal:${randomUUID()}`;
      await host.request({
        kind: 'open',
        tabId,
        partition: PERSONAL_PARTITION,
        userFacing: true,
        viewport: null,
        policy: { previewOrigins: [], sites: [{ pattern: '*', access: SiteAccess.Interact, queryPaths: [] }] },
        network: network(),
        integratedAuthServers: integratedAuthServers(),
      });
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
    async navigate(tabId: string, url: string) {
      get(tabId);
      const { errorText, isDownload } = navigationSchema.parse(
        await host.request({ kind: 'cdp', tabId, method: 'Page.navigate', params: { url } }),
      );
      if (errorText !== undefined && !isDownload)
        throw new AppError(ErrorCode.BrowserReadFailed, 'Web page could not be opened', { reason: errorText });
    },
    async snapshot(tabId: string, selection: boolean) {
      get(tabId);
      const response = await host.request({
        kind: 'cdp',
        tabId,
        method: 'Runtime.evaluate',
        params: { expression: captureText(selection), returnByValue: true },
      });
      const result = snapshotSchema.safeParse(response);
      if (!result.success) throw new AppError(ErrorCode.BrowserReadFailed, 'Page text unavailable');
      const snapshot = result.data.result.value;
      return { ...snapshot, title: withoutCredentials(snapshot.title) };
    },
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
