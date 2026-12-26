import { saveWorkbenchNoteInputSchema, type WorkbenchNoteDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useSourceAnchor } from '../assistant/source-location.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { ActionMenu } from './action-menu.tsx';
import { EditFailure } from './edit-failure.tsx';
import { createWorkbenchEditor } from './use-workbench-editor.ts';
import styles from './workbench.module.css';
import { useDeleteNote, useSaveNote, workbenchNotesQuery, workbenchSearchQuery } from './workbench.queries.ts';
import { recordAnchor } from './workbench-link.tsx';

type Props = {
  selectedNoteId: string | null;
  onSelectNote(id: string | null): void;
  onJumpToday(date?: string): void;
  onJumpReport(reportId: string): void;
  onExtractMemory(note: WorkbenchNoteDTO): void;
};

type NoteInput = Pick<WorkbenchNoteDTO, 'title' | 'content'> &
  Partial<Pick<WorkbenchNoteDTO, 'tags' | 'pinned' | 'projectId'>>;
const useNoteEditor = createWorkbenchEditor<WorkbenchNoteDTO, NoteInput>();

export function NotesView({ selectedNoteId, onSelectNote, onJumpToday, onJumpReport, onExtractMemory }: Props) {
  const [query, setQuery] = useState('');
  const { data: notes = [] } = useQuery(workbenchNotesQuery());
  const { data: projects = [] } = useQuery(projectsQuery);
  const { data: searchRes } = useQuery(workbenchSearchQuery(query));
  const saveNote = useSaveNote();
  const deleteNote = useDeleteNote();
  const shownNotes =
    query.trim().length > 0 && searchRes ? notes.filter((n) => searchRes.notes.some((hit) => hit.id === n.id)) : notes;

  const current = (selectedNoteId === null ? shownNotes[0] : notes.find((n) => n.id === selectedNoteId)) ?? null;
  const anchor = useSourceAnchor(recordAnchor('note', current?.id ?? ''));
  const editor = useNoteEditor(current?.id ?? '', current ?? undefined, (value, updatedAt) =>
    saveNote.mutateAsync({ ...value, id: current?.id, updatedAt }),
  );
  const note = current ? { ...current, ...editor.value } : null;

  useEffect(() => {
    if (current && current.id !== selectedNoteId) onSelectNote(current.id);
  }, [current, selectedNoteId, onSelectNote]);

  function edit(change: Partial<NoteInput>, immediate = false) {
    if (!current) return;
    editor.edit({ title: current.title, content: current.content, ...editor.value, ...change });
    if (immediate) editor.flush();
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
                onClick={() => onSelectNote(n.id)}
              >
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className={styles.listRowTitle}>{C.noteName(n.title, n.content)}</span>
                  {n.pinned && <span className={`${styles.badge} ${styles.badgeAccent}`}>{C.pinned}</span>}
                </div>
                <span className={styles.listRowSub}>{n.content.replace(/[#`*]/g, '').slice(0, 64)}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className={styles.detailCol}>
        {deleteNote.isError && <ErrorState error={deleteNote.error} />}
        {current && note ? (
          <>
            <div className={styles.detailBar}>
              <span className="hint">
                {note.projectId ? (projectMap.get(note.projectId) ?? C.noProject) : C.noProject} ·{' '}
                {!editor.error && (editor.saving ? C.saving : C.autoSaved)}
              </span>
              <ActionMenu
                label={C.moreActions}
                items={[
                  {
                    kind: 'item',
                    label: C.extractMemory,
                    onSelect: () =>
                      void editor.afterSave((saved, stillHere) => {
                        if (stillHere) onExtractMemory(saved);
                      }),
                  },
                  {
                    kind: 'item',
                    label: note.pinned ? C.unpinNote : C.pinNote,
                    onSelect: () => edit({ pinned: !note.pinned }, true),
                  },
                  { kind: 'separator' },
                  {
                    kind: 'item',
                    label: `${C.projectOwner}：${C.noProject}`,
                    ...(note.projectId === null ? { hint: '✓' } : {}),
                    onSelect: () => edit({ projectId: null }, true),
                  },
                  ...projects.map((p) => ({
                    kind: 'item' as const,
                    label: `${C.projectOwner}：${p.name}`,
                    ...(note.projectId === p.id ? { hint: '✓' } : {}),
                    onSelect: () => edit({ projectId: p.id }, true),
                  })),
                  { kind: 'separator' },
                  {
                    kind: 'item',
                    label: C.deleteNote,
                    danger: true,
                    onSelect: () => {
                      deleteNote.mutate(current.id, {
                        onSuccess: () => {
                          editor.discard();
                          onSelectNote(null);
                        },
                      });
                    },
                  },
                ]}
              />
            </div>
            <EditFailure
              error={editor.error}
              latest={[current.title, current.content].join('\n')}
              retry={editor.retry}
            />
            <div className={styles.detailScroll}>
              <div className={styles.docSheet}>
                <input
                  className={styles.docTitleInput}
                  value={note.title}
                  onBlur={editor.flush}
                  onChange={(e) => edit({ title: e.target.value })}
                  placeholder={C.noteTitlePlaceholder}
                />
                <NoteTags key={current.id} tags={note.tags} onChange={(tags) => edit({ tags }, true)} />
                <textarea
                  ref={anchor}
                  className={styles.docBodyInput}
                  value={note.content}
                  onBlur={editor.flush}
                  onChange={(e) => edit({ content: e.target.value })}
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

// 只有按回车且通过保存契约的标签才加入笔记，输入框里的未完成内容不参与正文自动保存。
function NoteTags({ tags, onChange }: { tags: string[]; onChange(tags: string[]): void }) {
  const [error, setError] = useState<string>();
  const errorId = useId();
  return (
    <div className={`${styles.noteTags} row wrap`}>
      {tags.map((tag) => (
        <span key={tag} className={styles.badge}>
          # {tag}
        </span>
      ))}
      <input
        className={`${styles.todoAddInput} ${styles.tagInput}`}
        placeholder={C.addTagPlaceholder}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        onChange={() => setError(undefined)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (e.key !== 'Enter' && e.key !== 'Escape') return;
          e.preventDefault();
          const raw = e.currentTarget.value;
          if (e.key === 'Enter' && raw && !tags.includes(raw.trim())) {
            const result = saveWorkbenchNoteInputSchema.shape.tags.unwrap().safeParse([...tags, raw]);
            if (!result.success) {
              const issue = result.error.issues[0];
              if (issue?.code !== 'too_big') setError(C.tagBlank);
              else if (issue.path.length) setError(C.tagTooLong(Number(issue.maximum)));
              else setError(C.tagLimit(Number(issue.maximum)));
              return;
            }
            onChange(result.data);
          }
          setError(undefined);
          e.currentTarget.value = '';
        }}
      />
      {error && (
        <span className={styles.tagError} id={errorId} role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
