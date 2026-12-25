import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { ActionMenu } from './action-menu.tsx';
import { createDebouncedSaver, reconcileRemoteText } from './debounced-save.ts';
import styles from './workbench.module.css';
import { useDeleteNote, useSaveNote, workbenchNotesQuery, workbenchSearchQuery } from './workbench.queries.ts';

type Props = {
  selectedNoteId: string | null;
  onSelectNote(id: string | null): void;
  onJumpToday(date?: string): void;
  onJumpReport(reportId: string): void;
  onExtractMemory(title: string, content: string): void;
};

export function NotesView({ selectedNoteId, onSelectNote, onJumpToday, onJumpReport, onExtractMemory }: Props) {
  const [query, setQuery] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');
  const [tagInput, setTagInput] = useState('');
  const [hasPendingSave, setHasPendingSave] = useState(false);
  const [loadedNoteId, setLoadedNoteId] = useState('');
  const loadedId = useRef('');
  const lastSyncedNoteRef = useRef<{ id: string; updatedAt: number; title: string; content: string } | null>(null);
  const submittedContentsRef = useRef<Set<string>>(new Set());
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;
  const bodyDraftRef = useRef(bodyDraft);
  bodyDraftRef.current = bodyDraft;

  const { data: notes = [] } = useQuery(workbenchNotesQuery());
  const { data: projects = [] } = useQuery(projectsQuery);
  const { data: searchRes } = useQuery(workbenchSearchQuery(query));
  const saveNote = useSaveNote();
  const deleteNote = useDeleteNote();
  const mutateNoteRef = useRef(saveNote.mutate);
  mutateNoteRef.current = saveNote.mutate;
  const saverRef = useRef(
    createDebouncedSaver<{ id: string; title: string; content: string }>((payload) => {
      setHasPendingSave(false);
      if (!payload.title.trim()) return;
      submittedContentsRef.current.add(payload.content);
      mutateNoteRef.current({ id: payload.id, title: payload.title.trim(), content: payload.content });
    }, 450),
  );

  function flushNoteSave() {
    if (saverRef.current.flush()) setHasPendingSave(false);
  }

  function selectNote(id: string | null) {
    flushNoteSave();
    onSelectNote(id);
  }

  function saveNoteNow(payload: Parameters<typeof saveNote.mutate>[0]) {
    saverRef.current.cancel();
    setHasPendingSave(false);
    if (typeof payload.content === 'string') submittedContentsRef.current.add(payload.content);
    saveNote.mutate(payload);
  }

  const shownNotes =
    query.trim().length > 0 && searchRes ? notes.filter((n) => searchRes.notes.some((hit) => hit.id === n.id)) : notes;

  const current = notes.find((n) => n.id === selectedNoteId) ?? shownNotes[0] ?? null;
  const noteReady = current !== null && loadedNoteId === current.id;

  useEffect(() => {
    if (!current) return;
    if (current.id !== loadedId.current) {
      if (loadedId.current) saverRef.current.flush();
      submittedContentsRef.current.clear();
      setHasPendingSave(false);
      loadedId.current = current.id;
      setLoadedNoteId(current.id);
      setTitleDraft(current.title);
      setBodyDraft(current.content);
      lastSyncedNoteRef.current = {
        id: current.id,
        updatedAt: current.updatedAt,
        title: current.title,
        content: current.content,
      };
      if (current.id !== selectedNoteId) onSelectNote(current.id);
      return;
    }
    const prev = lastSyncedNoteRef.current;
    if (prev && current.updatedAt !== prev.updatedAt) {
      const hasLocalEdit = saverRef.current.isPending() || saveNote.isPending;
      const isSelfEcho = submittedContentsRef.current.delete(current.content);
      const bodyRes = reconcileRemoteText(
        bodyDraftRef.current,
        prev.content,
        current.content,
        hasLocalEdit,
        isSelfEcho,
      );
      const nextTitle = !hasLocalEdit ? current.title : titleDraftRef.current;
      lastSyncedNoteRef.current = {
        id: current.id,
        updatedAt: current.updatedAt,
        title: current.title,
        content: current.content,
      };
      if (!hasLocalEdit && nextTitle !== titleDraftRef.current) setTitleDraft(nextTitle);
      if (bodyRes.nextDraft !== bodyDraftRef.current) {
        setBodyDraft(bodyRes.nextDraft);
        if (bodyRes.needsResave) {
          setHasPendingSave(true);
          saverRef.current.schedule({ id: current.id, title: nextTitle, content: bodyRes.nextDraft });
        }
      }
    }
  }, [current, selectedNoteId, onSelectNote, saveNote.isPending]);

  useEffect(
    () => () => {
      saverRef.current.flush();
    },
    [],
  );

  function scheduleSave(nextTitle: string, nextBody: string) {
    if (!noteReady || !current) return;
    setTitleDraft(nextTitle);
    setBodyDraft(nextBody);
    setHasPendingSave(true);
    saverRef.current.schedule({ id: current.id, title: nextTitle, content: nextBody });
  }

  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  const hasCrossHits =
    query.trim().length > 0 &&
    searchRes &&
    (searchRes.journals.length > 0 || searchRes.todos.length > 0 || searchRes.reports.length > 0);

  return (
    <div className={styles.splitPane}>
      <div className={styles.listCol}>
        <div className={styles.listHead}>
          <div className={styles.searchWrap}>
            <Icon name="search" size="sm" />
            <input
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={C.searchNotesPlaceholder}
            />
            {query && <IconButton icon="x" label={C.cancel} onClick={() => setQuery('')} />}
          </div>
        </div>
        {hasCrossHits && searchRes && (
          <div className={styles.crossHits}>
            <span>{C.otherHits}</span>
            {searchRes.journals.length > 0 && (
              <button
                type="button"
                className={styles.crossLink}
                onClick={() => onJumpToday(searchRes.journals[0]?.date ?? undefined)}
              >
                {C.hitJournal(searchRes.journals.length)}
              </button>
            )}
            {searchRes.todos.length > 0 && (
              <button
                type="button"
                className={styles.crossLink}
                onClick={() => onJumpToday(searchRes.todos[0]?.date ?? undefined)}
              >
                {C.hitTodo(searchRes.todos.length)}
              </button>
            )}
            {searchRes.reports.length > 0 && (
              <button
                type="button"
                className={styles.crossLink}
                onClick={() => {
                  const first = searchRes.reports[0];
                  if (first) onJumpReport(first.id);
                }}
              >
                {C.hitReport(searchRes.reports.length)}
              </button>
            )}
          </div>
        )}
        <div className={styles.listScroll}>
          {shownNotes.length === 0 ? (
            <p className="hint" style={{ padding: '20px 14px' }}>
              {C.noNotes}
            </p>
          ) : (
            shownNotes.map((n) => (
              <button
                key={n.id}
                type="button"
                className={`${styles.listRow} ${current?.id === n.id ? styles.listRowActive : ''}`}
                onClick={() => selectNote(n.id)}
              >
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className={styles.listRowTitle}>{n.title}</span>
                  {n.pinned && <span className={`${styles.badge} ${styles.badgeAccent}`}>{C.pinned}</span>}
                </div>
                <span className={styles.listRowSub}>{n.content.replace(/[#`*]/g, '').slice(0, 64)}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className={styles.detailCol}>
        {current ? (
          <>
            <div className={styles.detailBar}>
              <span className="hint">
                {current.projectId ? (projectMap.get(current.projectId) ?? C.noProject) : C.noProject} ·{' '}
                {saveNote.isPending || hasPendingSave ? C.saving : C.autoSaved}
              </span>
              <ActionMenu
                label={C.moreActions}
                items={[
                  {
                    kind: 'item',
                    label: C.extractMemory,
                    onSelect: () => onExtractMemory(titleDraft || current.title, bodyDraft || current.content),
                  },
                  {
                    kind: 'item',
                    label: current.pinned ? C.unpinNote : C.pinNote,
                    onSelect: () =>
                      saveNoteNow({
                        id: current.id,
                        title: titleDraft || current.title,
                        content: bodyDraft,
                        pinned: !current.pinned,
                      }),
                  },
                  { kind: 'separator' },
                  {
                    kind: 'item',
                    label: `${C.projectOwner}：${C.noProject}`,
                    ...(current.projectId === null ? { hint: '✓' } : {}),
                    onSelect: () =>
                      saveNoteNow({
                        id: current.id,
                        title: titleDraft || current.title,
                        content: bodyDraft,
                        projectId: null,
                      }),
                  },
                  ...projects.map((p) => ({
                    kind: 'item' as const,
                    label: `${C.projectOwner}：${p.name}`,
                    ...(current.projectId === p.id ? { hint: '✓' } : {}),
                    onSelect: () =>
                      saveNoteNow({
                        id: current.id,
                        title: titleDraft || current.title,
                        content: bodyDraft,
                        projectId: p.id,
                      }),
                  })),
                  { kind: 'separator' },
                  {
                    kind: 'item',
                    label: C.deleteNote,
                    danger: true,
                    onSelect: () => {
                      saverRef.current.cancel();
                      setHasPendingSave(false);
                      deleteNote.mutate(current.id);
                      loadedId.current = '';
                      setLoadedNoteId('');
                      onSelectNote(null);
                    },
                  },
                ]}
              />
            </div>
            <div className={styles.detailScroll}>
              <div className={styles.docSheet}>
                <input
                  className={styles.docTitleInput}
                  value={noteReady ? titleDraft : ''}
                  disabled={!noteReady}
                  onBlur={flushNoteSave}
                  onChange={(e) => scheduleSave(e.target.value, bodyDraft)}
                  placeholder={C.noteTitlePlaceholder}
                />
                <div className="row wrap">
                  {current.tags.map((t) => (
                    <span key={t} className={styles.badge}>
                      # {t}
                    </span>
                  ))}
                  <input
                    className={styles.todoAddInput}
                    style={{ maxWidth: 130, fontSize: 12 }}
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    placeholder={C.addTagPlaceholder}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && tagInput.trim()) {
                        e.preventDefault();
                        const next = tagInput.trim();
                        setTagInput('');
                        if (!current.tags.includes(next)) {
                          saveNoteNow({
                            id: current.id,
                            title: titleDraft || current.title,
                            content: bodyDraft,
                            tags: [...current.tags, next],
                          });
                        }
                      }
                    }}
                  />
                </div>
                <textarea
                  className={styles.docBodyInput}
                  value={noteReady ? bodyDraft : ''}
                  disabled={!noteReady}
                  onBlur={flushNoteSave}
                  onChange={(e) => scheduleSave(titleDraft, e.target.value)}
                  placeholder={C.noteBodyPlaceholder}
                />
              </div>
            </div>
          </>
        ) : (
          <div className={styles.detailScroll}>
            <p className="hint">{C.noNotes}</p>
          </div>
        )}
      </div>
    </div>
  );
}
