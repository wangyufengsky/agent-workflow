import {
  BROWSER_UNTRUSTED_ISSUER,
  BROWSER_UNTRUSTED_ISSUER_REASON,
  bookmarkPersonalPageOp,
  closeUserTabOp,
  ErrorCode,
  navigatePersonalTabOp,
  openPersonalTabOp,
  type PersonalTab,
  readWebsiteRequestSchema,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { ApiError, callOperation } from '../../api/client.ts';
import { CA_SETTING_ID, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ExternalLink } from '../../components/external-link.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_BROWSER_COPY as C, PREVIEW_PANE_COPY as P } from '../../copy/browser.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { closeTab, openWorkspaceTab, tabKey } from '../assistant/workspace-state.ts';
import { usePlacedTab } from '../preview/use-placed-tab.ts';
import styles from './browser.module.css';
import { BrowserLibrary, type Library } from './browser-library.tsx';
import { personalTabsQuery } from './personal-access.tsx';
import { PersonalTools } from './personal-evidence.tsx';
import { SharePage } from './share-page.tsx';

const useBrowser = create<{ selected: string | null; requested: string | null }>(() => ({
  selected: null,
  requested: null,
}));

export const openBrowserUrl = (requested: string) => useBrowser.setState({ requested });

const titleOf = (tab: PersonalTab) => tab.title || tab.url || C.tab;
const ZOOM = [0.25, 0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

type Props = {
  split: boolean;
  workspace?: { id: string; tabId?: string | undefined } | undefined;
  onToggleSplit: () => void;
  onShare: (text: string) => void;
};

export function BrowserPage({ split, onToggleSplit, onShare, workspace }: Props) {
  const browser = window.aw?.browser;
  const qc = useQueryClient();
  const standalone = useBrowser((s) => s.selected);
  const id = workspace?.id;
  const select = useCallback(
    (selected: string) => {
      if (id) openWorkspaceTab(id, { kind: 'browser', id: selected });
      else useBrowser.setState({ selected });
    },
    [id],
  );
  const requested = useBrowser((s) => s.requested);
  const area = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const [library, setLibrary] = useState<Library | null>(null);
  const [share, setShare] = useState(false);
  const [invalid, setInvalid] = useState(false);

  const state = useQuery(personalTabsQuery);
  const tabs = state.data?.tabs ?? [];
  const current = workspace?.tabId
    ? tabs.find((t) => t.tabId === workspace.tabId)
    : (tabs.find((t) => t.tabId === standalone) ?? tabs.at(-1));
  const currentId = current?.tabId;
  // 首次从工作台打开时复用已有的个人页签；之后由会话自己的原生 ID 决定显示哪一个。
  useEffect(() => {
    if (id && !workspace?.tabId && currentId && !requested) select(currentId);
  }, [id, workspace?.tabId, currentId, requested, select]);
  const grant = state.data?.access;
  const untrusted = current?.error === BROWSER_UNTRUSTED_ISSUER && current.url !== '';
  const visible = current !== undefined && current.url !== '' && !current.detached && !untrusted;
  usePlacedTab(visible ? current.tabId : null, area, split);

  const refresh = () => qc.invalidateQueries({ queryKey: personalTabsQuery.queryKey });
  const {
    mutate: visit,
    error: visitError,
    isPending: opening,
  } = useMutation({
    mutationFn: async ({ tabId, url }: { tabId?: string; url?: string }) => {
      let id = tabId;
      if (id === undefined) {
        id = (await callOperation(openPersonalTabOp, {})).tabId;
        await refresh();
        select(id);
        if (url === undefined) address.current?.focus();
      }
      if (url !== undefined) await callOperation(navigatePersonalTabOp, { tabId: id, url });
    },
    onSuccess: refresh,
  });
  // 外链进入个人分区。消费请求后，即使严格模式重新执行 effect 也不会开第二页。
  useEffect(() => {
    if (requested !== null && useBrowser.getState().requested === requested) {
      useBrowser.setState({ requested: null });
      visit({ url: requested });
    }
  }, [requested, visit]);

  const remove = useMutation({
    mutationFn: (tabId: string) => callOperation(closeUserTabOp, { tabId }),
    onSuccess: async (_, tabId) => {
      await refresh();
      if (id) closeTab(id, tabKey({ kind: 'browser', id: tabId }));
    },
  });
  const bookmark = useMutation({
    mutationFn: (tabId: string) => callOperation(bookmarkPersonalPageOp, { action: { kind: 'add', tabId } }),
    onSuccess: () => setLibrary('bookmarks'),
  });
  // 桌面端由原生标签报告证书失败和刷新结果，地址栏请求的错误不会随原生刷新清除。
  const reportedByTab =
    browser !== undefined &&
    visitError instanceof ApiError &&
    visitError.code === ErrorCode.BrowserReadFailed &&
    visitError.details?.reason === BROWSER_UNTRUSTED_ISSUER_REASON;
  const error = state.error ?? (reportedByTab ? null : visitError) ?? remove.error ?? bookmark.error;
  const go = (url: string) => {
    const result = readWebsiteRequestSchema.safeParse({ url: /^[^/:]+:(?!\d)/.test(url) ? url : `https://${url}` });
    setInvalid(!result.success);
    if (result.success) visit({ ...result.data, ...(current === undefined ? {} : { tabId: current.tabId }) });
  };
  return (
    <section aria-label={C.browser} className={styles.browser}>
      <fieldset className={styles.tabs} aria-label={C.tabs}>
        {tabs.map((tab) => (
          <div className={styles.tab} key={tab.tabId} data-active={current === tab || undefined}>
            <button
              type="button"
              className="ellipsis"
              title={titleOf(tab)}
              aria-pressed={current === tab}
              onClick={() => select(tab.tabId)}
            >
              {tab.loading && <span className="spin" />} {titleOf(tab)}
            </button>
            {/* 控制方和动作在顶部控制栏。标记放在对应页签，接管时不改变原生网页的坐标。 */}
            {grant && (!id || id === grant.conversationId) && tab.tabId === grant.tabId && grant.mode !== 'read' && (
              <span className="badge st-run" role="status">
                {TABS_COPY.live}
              </span>
            )}
            <IconButton
              icon="x"
              label={workspace ? TABS_COPY.closePage + '「' + titleOf(tab) + '」' : C.closeTab(titleOf(tab))}
              onClick={() => remove.mutate(tab.tabId)}
            />
          </div>
        ))}
        <IconButton icon="plus" label={C.newTab} onClick={() => visit({})} />
      </fieldset>
      <div className={styles.toolbar}>
        {browser !== undefined && current !== undefined && (
          <>
            <IconButton
              icon="chevLeft"
              label={P.back}
              disabled={!current.back}
              onClick={() => browser.back(current.tabId)}
            />
            <IconButton
              icon="chevRight"
              label={P.forward}
              disabled={!current.forward}
              onClick={() => browser.forward(current.tabId)}
            />
            <IconButton
              icon="refresh"
              label={P.reload}
              disabled={!current.url}
              onClick={() => browser.reload(current.tabId)}
            />
          </>
        )}
        <form
          className={styles.address}
          onSubmit={(e) => {
            e.preventDefault();
            if (address.current !== null) go(address.current.value.trim());
          }}
        >
          <input
            className="input"
            aria-label={C.address}
            placeholder={C.placeholder}
            autoComplete="off"
            spellCheck={false}
            required
            ref={address}
            key={current === undefined ? 'blank' : current.tabId + current.url}
            defaultValue={current?.url}
            onChange={() => setInvalid(false)}
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button variant="primary" size="sm" type="submit" pending={opening}>
            {C.open}
          </Button>
        </form>
        <IconButton icon="book" label={C.bookmarks} onClick={() => setLibrary('bookmarks')} />
        <IconButton icon="clock" label={C.history} onClick={() => setLibrary('history')} />
        {browser !== undefined && (
          <IconButton icon="download" label={C.downloads} onClick={() => setLibrary('downloads')} />
        )}
      </div>
      <div className={styles.controls}>
        {!workspace && (
          <Button size="sm" icon={split ? 'expand' : 'split'} onClick={onToggleSplit}>
            {split ? C.full : C.split}
          </Button>
        )}
        {current !== undefined && current.url !== '' && (
          <>
            {browser !== undefined && (
              <>
                <Button
                  size="sm"
                  icon="external"
                  onClick={() =>
                    browser.personal({ kind: 'detach', tabId: current.tabId, detached: !current.detached })
                  }
                >
                  {current.detached ? C.attach : C.detach}
                </Button>
                <select
                  aria-label={C.zoom}
                  className="input"
                  value={Math.round(current.zoom * 100)}
                  onChange={(e) =>
                    browser.personal({ kind: 'zoom', tabId: current.tabId, factor: Number(e.target.value) / 100 })
                  }
                >
                  {ZOOM.map((factor) => (
                    <option key={factor} value={Math.round(factor * 100)}>
                      {Math.round(factor * 100)}%
                    </option>
                  ))}
                </select>
              </>
            )}
            <Button size="sm" variant="ghost" onClick={() => bookmark.mutate(current.tabId)}>
              {C.bookmark}
            </Button>
            <ExternalLink href={current.url}>{P.openExternal}</ExternalLink>
            <PersonalTools armed={current.picking === true} key={current.tabId} tabId={current.tabId} />
            <div className={styles.share}>
              <Button size="sm" icon="message" onClick={() => setShare(true)}>
                {C.share}
              </Button>
            </div>
          </>
        )}
      </div>
      {workspace?.tabId && state.isSuccess && !current && <p role="status">{TABS_COPY.closedPage}</p>}
      {invalid && <p role="alert">{C.invalid}</p>}
      {current?.error && !untrusted && <p role="alert">{C.failed(current.error)}</p>}
      {error !== null && <ErrorState error={error} />}
      <div ref={area} className={styles.area}>
        {untrusted ? (
          <div role="alert" className={styles.blank}>
            <h2>{C.certificateTitle}</h2>
            <p>{C.certificateIssuer(new URL(current.url).host)}</p>
            <p className="hint">{C.certificateHelp}</p>
            <Link
              className="btn primary"
              to={ROUTES.settings}
              hash={CA_SETTING_ID}
              hashScrollIntoView={{ block: 'center' }}
            >
              {C.certificateSettings}
            </Link>
            <code className="hint">{current.error}</code>
          </div>
        ) : current?.detached ? (
          <p>{C.detached}</p>
        ) : current === undefined || current.url === '' ? (
          <div className={styles.blank}>
            <h2>{opening || current?.loading ? C.loading : C.blank}</h2>
            <p className="hint">{C.private}</p>
          </div>
        ) : (
          browser === undefined && <p>{C.desktop}</p>
        )}
      </div>
      {library !== null && (
        <BrowserLibrary
          list={library}
          downloads={state.data?.downloads ?? []}
          visit={go}
          close={() => setLibrary(null)}
        />
      )}
      {share && current !== undefined && (
        <SharePage tabId={current.tabId} close={() => setShare(false)} onShare={onShare} />
      )}
    </section>
  );
}
