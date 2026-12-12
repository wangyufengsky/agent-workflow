import { type AssistantConversationDTO, ATTACHMENTS_PER_INPUT_MAX, StatusTone, UiMode } from '@aw/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { toast } from '../../components/toast.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { BrowserSurface } from './browser-surface.tsx';
import { usePane, useWide } from './pane.tsx';
import { TerminalPanel } from './terminal-panel.tsx';
import s from './workspace.module.css';
import { WorkspaceChangesPane } from './workspace-changes.tsx';
import { Branch, WorkspaceContext } from './workspace-context.tsx';
import { WorkspaceFiles } from './workspace-files.tsx';
import { inWorkspace, openPanel, updateWorkbench, useWorkbench } from './workspace-state.ts';
import { WorkspaceToolsPane } from './workspace-tools.tsx';

type Props = { conversation: AssistantConversationDTO };
export function useLayout(c: AssistantConversationDTO) {
  const view = useWorkbench(c.id);
  const pro = useSettings()['ui.mode'] === UiMode.Pro;
  const wide = useWide(1200);
  const open = localStorage.getItem('aw.workbench.open');
  const panel =
    view.panel === undefined
      ? wide && c.workspace && (open === null ? pro : open === 'true')
        ? 'context'
        : null
      : view.panel;
  const terminal = inWorkspace(c) && (view.terminal ?? localStorage.getItem('aw.terminal.open') === 'true');
  return { panel, terminal, previewTaskId: view.previewTask ?? '', expanded: view.expanded === true };
}
export function WorkspaceTools({ conversation: c }: Props) {
  const { panel, terminal } = useLayout(c);
  return (
    <>
      {inWorkspace(c) && (
        <span className={s.location} title={c.workspace.directory}>
          <Branch conversation={c} /> · {c.workspace.directory}
        </span>
      )}
      {(['context', 'files', 'changes', 'tools'] as const).map(
        (item) =>
          (item === 'context' || inWorkspace(c)) && (
            <button
              type="button"
              key={item}
              className="btn sm"
              aria-pressed={panel === item}
              onClick={() => openPanel(c.id, panel === item ? null : item)}
            >
              {C[item]}
            </button>
          ),
      )}
      {inWorkspace(c) && (
        <button
          type="button"
          className="btn sm"
          aria-pressed={terminal}
          onClick={() => updateWorkbench(c.id, { terminal: !terminal })}
        >
          {C.terminal}
        </button>
      )}
    </>
  );
}
export function WorkspaceRail({ conversation: c }: Props) {
  const { panel, expanded } = useLayout(c);
  const pane = usePane('browser', 430, 300, 960);
  const qc = useQueryClient();
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1200px)');
    const changed = () => {
      if (!wide.matches) updateWorkbench(c.id, { panel: null, expanded: false });
    };
    wide.addEventListener('change', changed);
    return () => wide.removeEventListener('change', changed);
  }, [c.id]);
  if (!panel) return null;
  const width: CSSProperties & { '--rail-width': string } = { '--rail-width': `${pane.width}px` };
  const refresh = () => {
    for (const queryKey of [
      ['workspace', c.id],
      ['todos', c.id],
      ['context', 'assistant', c.id],
    ])
      void qc.invalidateQueries({ queryKey });
  };
  const close = () => {
    openPanel(c.id, null);
    useUiStore.getState().focusHomeInput();
  };
  return (
    <aside className={s.rail} aria-label={C[panel]} style={width} data-expanded={expanded || undefined}>
      {!expanded && pane.handle}
      <div className={s.head}>
        <strong>{C[panel]}</strong>
        <span className="grow" />
        {panel !== 'browser' && (
          <button type="button" className="btn sm" onClick={refresh}>
            {C.refresh}
          </button>
        )}
        <button type="button" className="btn sm" onClick={() => updateWorkbench(c.id, { expanded: !expanded })}>
          {expanded ? C.restore : C.expand}
        </button>
        <button type="button" className="btn sm" aria-label={C.close} onClick={close}>
          ×
        </button>
      </div>
      {panel === 'context' && <WorkspaceContext conversation={c} />}
      {panel === 'tools' && inWorkspace(c) && <WorkspaceToolsPane conversation={c} />}
      {panel === 'files' && inWorkspace(c) && <WorkspaceFiles conversation={c} />}
      {panel === 'changes' && inWorkspace(c) && <WorkspaceChangesPane conversation={c} />}
      {panel === 'browser' && (
        <div className={s.web}>
          <BrowserSurface besideConversation />
        </div>
      )}
    </aside>
  );
}
export function WorkspaceStack({ conversation: c, children }: Props & { children: ReactNode }) {
  const { terminal } = useLayout(c);
  const [height, resize] = useState(() => Number(localStorage.getItem('aw.terminal.height')) || 248);
  const start = useRef({ y: 0, height });
  const reserved = useWorkbench(c.id).refs?.length ?? 0;
  const files = useAttachmentDraft(reserved, c.id);
  const [draft, setDraft] = useTextDraft(`assistant:${c.id}`);
  const move = (value: number) => {
    const next = Math.min(800, Math.max(120, value));
    localStorage.setItem('aw.terminal.height', String(next));
    resize(next);
  };
  return (
    <div className={s.stack}>
      {children}
      {terminal && (
        <div className={s.terminal} style={{ height }}>
          <input
            className={s.resize}
            type="range"
            min={120}
            max={800}
            value={height}
            aria-orientation="vertical"
            aria-label={C.terminalResize}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.focus();
              e.currentTarget.setPointerCapture(e.pointerId);
              start.current = { y: e.clientY, height: e.currentTarget.parentElement?.clientHeight ?? height };
            }}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                move(start.current.height + start.current.y - e.clientY);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                move(height + (e.key === 'ArrowUp' ? 16 : -16));
              }
            }}
            onChange={(e) => move(e.target.valueAsNumber)}
          />
          <TerminalPanel
            key={c.id}
            conversation={c}
            onClose={() => {
              updateWorkbench(c.id, { terminal: false });
              useUiStore.getState().focusHomeInput();
            }}
            onAttach={(file) => {
              if (files.items.length + reserved >= ATTACHMENTS_PER_INPUT_MAX)
                toast(ATTACHMENTS_COPY.tooMany, StatusTone.Danger);
              else files.addFiles([file]);
              useUiStore.getState().focusHomeInput();
            }}
            onSendText={(text) => {
              setDraft([draft, text].filter(Boolean).join('\n'));
              useUiStore.getState().focusHomeInput();
            }}
          />
        </div>
      )}
    </div>
  );
}
