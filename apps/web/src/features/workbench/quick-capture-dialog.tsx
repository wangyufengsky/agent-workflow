import { WorkbenchNoteSource } from '@aw/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useAppendJournal, useSaveNote, useUpsertTodo } from './workbench.queries.ts';
import { localTodayDate } from './workbench-date.ts';

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  onSaved?(kind: 'todo' | 'journal' | 'note', showResult: boolean): void;
};

export function QuickCaptureDialog({ open, onOpenChange, onSaved }: Props) {
  const [kind, setKind] = useState<'todo' | 'journal' | 'note'>('todo');
  const [text, setText] = useState('');
  const [projectId, setProjectId] = useState('');

  const { data: projects = [] } = useQuery(projectsQuery);
  const upsertTodo = useUpsertTodo();
  const appendJournal = useAppendJournal();
  const saveNote = useSaveNote();
  const saving = upsertTodo.isPending || appendJournal.isPending || saveNote.isPending;
  const error = kind === 'todo' ? upsertTodo.error : kind === 'journal' ? appendJournal.error : saveNote.error;
  const latest = useRef({ kind, text, projectId, open });
  latest.current = { kind, text, projectId, open };

  function submit() {
    const trimmed = text.trim();
    if (saving || !trimmed) return;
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
    const now = latest.current;
    const unchanged = now.kind === kind && now.text === text && now.projectId === projectId;
    if (unchanged) {
      setText('');
      onOpenChange(false);
    }
    onSaved?.(kind, unchanged && now.open);
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-bg" />
        <Dialog.Content className="modal" style={{ maxWidth: 520, padding: 0, overflow: 'hidden' }}>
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
                  onClick={() => setKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <IconButton icon="x" label={C.cancel} onClick={() => onOpenChange(false)} />
          </div>
          {error && <ErrorState error={error} />}
          <textarea
            className="textarea"
            style={{ border: 0, borderRadius: 0, minHeight: 110, padding: '14px 16px' }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={C.capturePlaceholder}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div
            className="row"
            style={{
              justifyContent: 'space-between',
              padding: '10px 16px',
              borderTop: '1px solid var(--line)',
              background: 'var(--fill-1)',
            }}
          >
            <select
              className="select"
              style={{ width: 'auto', height: 30, fontSize: 12.5, padding: '0 28px 0 10px' }}
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">{C.noProject}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button type="button" className="btn primary sm" disabled={saving || !text.trim()} onClick={submit}>
              {C.save}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
