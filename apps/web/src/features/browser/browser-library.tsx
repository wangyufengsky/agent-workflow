import { bookmarkPersonalPageOp, clearPersonalHistoryOp, listPersonalPagesOp, type PersonalDownload } from '@aw/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_BROWSER_COPY as C } from '../../copy/browser.ts';
import styles from './browser.module.css';

export type Library = 'history' | 'bookmarks' | 'downloads';

export function BrowserLibrary({
  list,
  downloads,
  visit,
  close,
}: {
  list: Library;
  downloads: PersonalDownload[];
  visit: (url: string) => void;
  close: () => void;
}) {
  const pages = useQuery({
    queryKey: ['personal-browser', list],
    queryFn: list === 'downloads' ? skipToken : async () => (await callOperation(listPersonalPagesOp, { list })).items,
  });
  const remove = useMutation({
    mutationFn: (url: string) => callOperation(bookmarkPersonalPageOp, { action: { kind: 'remove', url } }),
  });
  const clear = useMutation({ mutationFn: () => callOperation(clearPersonalHistoryOp, {}) });
  const error = pages.error ?? remove.error ?? clear.error;
  return (
    <Drawer
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={C[list]}
      footer={
        list === 'history' && (
          <>
            <p className="hint">{C.clearedHelp}</p>
            <Button
              variant="danger"
              pending={clear.isPending}
              disabled={!pages.data?.length}
              onClick={() => clear.mutate()}
            >
              {C.clear}
            </Button>
          </>
        )
      }
    >
      {error !== null && <ErrorState error={error} />}
      {list === 'downloads' ? (
        <ul className={styles.list}>
          {downloads.length === 0 && <li>{C.noDownloads}</li>}
          {downloads.map(({ id, name, received, total, state, path }) => (
            <li key={id}>
              <div className={styles.item}>
                <b>{name}</b>
                <span className="hint">
                  {C.downloadState[state]} · {received.toLocaleString()} {total > 0 && ` / ${total.toLocaleString()}`} B
                </span>
              </div>
              {state === 'progressing' && (
                <Button size="sm" onClick={() => window.aw?.browser.personal({ kind: 'cancel', downloadId: id })}>
                  {C.stop}
                </Button>
              )}
              {path !== null && (
                <Button size="sm" onClick={() => void window.aw?.revealInFinder(path)}>
                  {C.reveal}
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <ul className={styles.list}>
          {pages.data?.length === 0 && <li>{list === 'history' ? C.noHistory : C.noBookmarks}</li>}
          {pages.data?.map(({ url, title, at, bookmarked }) => (
            <li key={url}>
              <button
                type="button"
                className={styles.item}
                onClick={() => {
                  close();
                  visit(url);
                }}
              >
                <b>{title || url}</b>
                <span className="hint">{url}</span>
                <small className="hint">{new Date(at).toLocaleString()}</small>
              </button>
              {bookmarked && (
                <IconButton
                  icon="trash"
                  label={C.unbookmark}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(url)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}
