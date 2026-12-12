import {
  bookmarkPersonalPageOp,
  closeUserTabOp,
  listPersonalBrowserOp,
  navigatePersonalTabOp,
  openPersonalTabOp,
  type PersonalTab,
  readWebsiteRequestSchema,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ExternalLink } from '../../components/external-link.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_BROWSER_COPY as C, PREVIEW_PANE_COPY as P } from '../../copy/browser.ts';
import { usePlacedTab } from '../preview/use-placed-tab.ts';
import styles from './browser.module.css';
import { BrowserLibrary, type Library } from './browser-library.tsx';
import { PersonalTools } from './personal-evidence.tsx';
import { SharePage } from './share-page.tsx';

const useBrowser = create<{ selected: string | null; requested: string | null }>(() => ({
  selected: null,
  requested: null,
}));
const select = (selected: string) => useBrowser.setState({ selected });
export const openBrowserUrl = (requested: string) => useBrowser.setState({ requested });

const titleOf = (tab: PersonalTab) => tab.title || tab.url || C.tab;
const ZOOM = [0.25, 0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

type Props = {
  split: boolean;
  onToggleSplit: () => void;
  onShare: (text: string) => void;
};

export function BrowserPage({ split, onToggleSplit, onShare }: Props) {
  const browser = window.aw?.browser;
  const qc = useQueryClient();
  const selected = useBrowser((s) => s.selected);
  const requested = useBrowser((s) => s.requested);
  const area = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const [library, setLibrary] = useState<Library | null>(null);
  const [share, setShare] = useState(false);
  const [invalid, setInvalid] = useState(false);

  const state = useQuery({
    queryKey: ['personal-browser', 'tabs'],
    queryFn: () => callOperation(listPersonalBrowserOp, {}),
  });
  const tabs = state.data?.tabs ?? [];
  const current = tabs.find((tab) => tab.tabId === selected) ?? tabs.at(-1);
  const visible = current !== undefined && current.url !== '' && !current.detached;
  usePlacedTab(visible ? current.tabId : null, area, split);

  const refresh = () => qc.invalidateQueries({ queryKey: ['personal-browser', 'tabs'] });
  const {
    mutate: visit,
    error: visitError,
    isPending: opening,
  } = useMutation({
    mutationFn: async ({ tabId, url }: { tabId?: string; url?: string }) => {
      let id = tabId;
      if (id === undefined) {
        id = (await callOperation(openPersonalTabOp, {})).tabId;
        select(id);
        await refresh();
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
    onSuccess: refresh,
  });
  const bookmark = useMutation({
    mutationFn: (tabId: string) => callOperation(bookmarkPersonalPageOp, { action: { kind: 'add', tabId } }),
    onSuccess: () => setLibrary('bookmarks'),
  });
  const error = state.error ?? visitError ?? remove.error ?? bookmark.error;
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
            <IconButton icon="x" label={C.closeTab(titleOf(tab))} onClick={() => remove.mutate(tab.tabId)} />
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
        <Button size="sm" icon={split ? 'expand' : 'split'} onClick={onToggleSplit}>
          {split ? C.full : C.split}
        </Button>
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
      {invalid && <p role="alert">{C.invalid}</p>}
      {current?.error && <p role="alert">{C.failed(current.error)}</p>}
      {error !== null && <ErrorState error={error} />}
      <div ref={area} className={styles.area}>
        {current?.detached ? (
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
