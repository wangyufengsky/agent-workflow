import { WorkbenchNoteSource } from '@aw/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { createContext, useRef, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { DEVELOPMENT_COPY } from '../../copy/development.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useMenuDialogFocus } from './action-menu.tsx';
import { useAppendJournal, useSaveNote, useUpsertTodo } from './workbench.queries.ts';
import { localTodayDate } from './workbench-date.ts';

type CaptureKind = 'todo' | 'journal' | 'note';
export type CaptureRequest = {
  onSaved?(kind: CaptureKind, showResult: boolean): void;
};

// 菜单与快捷键共用应用外壳里的这一份输入。打开工作台菜单时另带保存后的页面去向。
export const OpenQuickCapture = createContext<((request: CaptureRequest) => void) | null>(null);

export function QuickCaptureDialog({ request, onClose }: { request: CaptureRequest | null; onClose(): void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const focus = useMenuDialogFocus(input);
  const [draft, setDraft] = useState<{ kind: CaptureKind; text: string; projectId: string }>({
    kind: 'todo',
    text: '',
    projectId: '',
  });
  const { kind, text, projectId } = draft;
  const scoped = kind !== 'journal';
  const { data: projects = [], error: projectError } = useQuery({
    ...projectsQuery,
    enabled: request !== null && scoped,
  });
  const project = projects.find((p) => p.id === projectId);
  const unavailable = scoped && projectId !== '' && !project;
  const upsertTodo = useUpsertTodo();
  const appendJournal = useAppendJournal();
  const saveNote = useSaveNote();
  const saving = upsertTodo.isPending || appendJournal.isPending || saveNote.isPending;
  const error = kind === 'todo' ? upsertTodo.error : kind === 'journal' ? appendJournal.error : saveNote.error;
  const canSave = !saving && !unavailable && !!text.trim();
  const latest = useRef({ draft, request });
  latest.current = { draft, request };

  function submit() {
    const trimmed = text.trim();
    if (!canSave) return;
    const today = localTodayDate();
    const pid = projectId || null;
    if (kind === 'todo') {
      upsertTodo.mutate(
        { date: today, title: trimmed, projectId: pid, sourceLabel: C.quickCapture },
        { onSuccess: done },
      );
    } else if (kind === 'journal') {
      appendJournal.mutate({ date: today, content: `- ${trimmed}` }, { onSuccess: done });
    } else {
      const lines = trimmed.split('\n');
      saveNote.mutate(
        {
          title: (lines[0] ?? trimmed).slice(0, 60),
          content: lines.slice(1).join('\n') || trimmed,
          projectId: pid,
          sourceType: WorkbenchNoteSource.Capture,
        },
        { onSuccess: done },
      );
    }
  }

  function done() {
    const sameDraft = latest.current.draft === draft;
    const sameDialog = latest.current.request === request;
    if (sameDraft) {
      setDraft({ ...draft, text: '' });
      if (sameDialog) onClose();
    }
    request?.onSaved?.(kind, sameDraft && sameDialog);
  }

  return (
    <Dialog.Root open={request !== null} onOpenChange={onClose}>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content {...focus} className="dialog" data-wide style={{ maxWidth: 520 }}>
          <div
            className="row"
            style={{
              justifyContent: 'space-between',
              padding: '10px 16px',
              borderBottom: '1px solid var(--line)',
            }}
          >
            <div className="row">
              <Dialog.Title className="sr">{C.quickCapture}</Dialog.Title>
              {(
                [
                  ['todo', C.captureTodo],
                  ['journal', C.captureJournal],
                  ['note', C.captureNote],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={kind === k ? 'btn secondary sm' : 'btn ghost sm'}
                  aria-pressed={kind === k}
                  onClick={() => {
                    if (kind !== k) setDraft({ ...draft, kind: k });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <IconButton icon="x" label={C.cancel} onClick={onClose} />
          </div>
          {scoped && projectError && <ErrorState error={projectError} />}
          {error && <ErrorState error={error} />}
          <textarea
            ref={input}
            aria-label={C.quickCapture}
            className="textarea"
            style={{ border: 0, borderRadius: 0, minHeight: 110, padding: '14px 16px' }}
            value={text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            placeholder={C.capturePlaceholder}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div
            className="row"
            style={{
              justifyContent: 'flex-end',
              padding: '10px 16px',
              borderTop: '1px solid var(--line)',
              background: 'var(--fill-1)',
            }}
          >
            {scoped && (
              <select
                className="select ellipsis"
                aria-label={C.captureProject}
                title={unavailable ? DEVELOPMENT_COPY.unavailableProject : (project?.name ?? C.noProject)}
                style={{
                  width: 'auto',
                  marginRight: 'auto',
                  minWidth: 0,
                  height: 30,
                  fontSize: 12.5,
                  padding: '0 28px 0 10px',
                }}
                value={projectId}
                onChange={(e) => setDraft({ ...draft, projectId: e.target.value })}
              >
                {unavailable && (
                  <option disabled value={projectId}>
                    {DEVELOPMENT_COPY.unavailableProject}
                  </option>
                )}
                <option value="">{C.noProject}</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="btn primary sm" disabled={!canSave} onClick={submit}>
              {saving ? C.saving : C.save}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
