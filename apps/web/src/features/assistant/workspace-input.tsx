import {
  type AssistantConversationDTO,
  ATTACHMENTS_PER_INPUT_MAX,
  DevelopmentRole,
  type PermissionMode,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type KeyboardEvent, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { useCompact } from '../context/manual-compact.tsx';
import type { AddMenuItem } from './add-menu.tsx';
import { useUpdateConversation } from './assistant.queries.ts';
import { DevelopmentControls, type DevelopmentHandle, workspaceLabel } from './development-controls.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { HistoryActions } from './history-actions.tsx';
import { StartCollaboration } from './session-start.tsx';
import { type CommandAction, useCommands } from './use-commands.tsx';
import s from './workspace.module.css';
import {
  addReference,
  fileQuery,
  filesQuery,
  inWorkspace,
  openPanel,
  updateWorkbench,
  useWorkbench,
} from './workspace-state.ts';

export function useWorkspaceInput(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (t: string) => void,
  skillIds: string[],
  setSkillIds: (ids: string[]) => void,
  enabled: boolean,
  c: AssistantConversationDTO | undefined,
  projectId: string | null,
  attachments: { attachmentIds: string[]; clearAttachments: () => void; permissionMode: PermissionMode },
  model: RefObject<HTMLSelectElement | null>,
  pickFile: () => void,
  header?: RefObject<DevelopmentHandle | null>,
) {
  const navigate = useNavigate();
  const changeAgent = useUpdateConversation();
  const [dialog, show] = useState<'plan' | 'collaboration'>();
  const close = () => show(undefined);
  useEffect(() => {
    const attach = () => {
      if (input.current && !input.current.closest('[inert],[aria-hidden="true"]') && !input.current.disabled)
        pickFile();
    };
    window.addEventListener('aw:attach', attach);
    return () => window.removeEventListener('aw:attach', attach);
  }, [input, pickFile]);
  const items: AddMenuItem[] = [
    { icon: 'sparkle', label: SESSION_COPY.skill, onSelect: () => slash.openSkills() },
    {
      icon: 'list',
      label: SESSION_COPY.plan,
      onSelect: () => {
        if (!c?.workspace) show('plan');
        else if (c.agent?.role === DevelopmentRole.Plan) controls.current?.openAgents();
        else changeAgent.mutate({ id: c.id, agentId: DevelopmentRole.Plan });
      },
    },
    { icon: 'users', label: SESSION_COPY.collaborate, onSelect: () => show('collaboration') },
  ];
  const local = useRef<DevelopmentHandle>(null);
  const controls = header ?? local;
  const history = useRef<{ run(action: 'fork' | 'undo' | 'redo'): void }>(null);
  const compact = useCompact();
  const [notice, say] = useState('');
  const view = useWorkbench(c?.id ?? '');
  const refs = view.refs ?? [];
  const id = useId();
  const client = useQueryClient();
  const [cursor, at] = useState<number | null>(null);
  const [active, choose] = useState(0);
  const mention =
    enabled && inWorkspace(c) && cursor !== null ? text.slice(0, cursor).match(/(?:^|\s)(@[^@\n]*)$/u)?.[1] : undefined;
  const query = mention?.slice(1) ?? '';
  const range = query.match(/:(\d+)(?:-(\d+))?$/);
  const needle = range ? query.slice(0, range.index) : query;
  const search = useQuery({
    queryKey: ['workspace', c?.id, c?.workspace?.id, 'mention', needle],
    enabled: mention !== undefined,
    queryFn: async () => {
      if (!inWorkspace(c)) return [];
      const data = await client.fetchQuery(filesQuery(c, '', needle || ' '));
      return data.items;
    },
  });
  const results = search.data ?? [];
  const position = Math.max(0, Math.min(results.length - 1, active));
  function home() {
    if (c && window.location.pathname !== ROUTES.home)
      void navigate({ to: ROUTES.home, search: { conversation: c.id } });
  }
  const attach = useMutation({
    mutationFn: async (path: string) => {
      if (!inWorkspace(c) || cursor === null || !mention) return;
      if (attachments.attachmentIds.length + refs.length >= ATTACHMENTS_PER_INPUT_MAX) {
        say(ATTACHMENTS_COPY.tooMany);
        return;
      }
      const file = await client.fetchQuery(fileQuery(c, path));
      if (file.kind !== 'text') {
        say(file.kind === 'large' ? C.large(file.size) : C.binary);
        return;
      }
      const lines = range ? { from: Number(range[1]), to: Number(range[2] ?? range[1]) } : undefined;
      if (
        lines &&
        (lines.from < 1 || lines.to < lines.from || lines.to > file.content.replace(/\r?\n$/, '').split('\n').length)
      ) {
        say(C.invalid);
        return;
      }
      addReference(c.id, { workspaceId: c.workspace.id, path, version: file.version, ...(lines ? { lines } : {}) });
      const current = input.current;
      if (current?.value.slice(0, cursor).endsWith(mention))
        setText(current.value.slice(0, cursor - mention.length) + current.value.slice(cursor));
      at(null);
      say('');
      current?.focus();
    },
  });
  function select(i: number) {
    const item = results[i];
    if (!item || cursor === null || !mention) return;
    if (item.directory) {
      const prefix = `${text.slice(0, cursor - mention.length)}@${item.path}/`;
      setText(prefix + text.slice(cursor));
      at(prefix.length);
      choose(0);
    } else attach.mutate(item.path);
  }
  async function openSessions() {
    await navigate({ to: ROUTES.home, search: c ? { conversation: c.id } : { assistant: true } });
    window.dispatchEvent(new Event('aw:show-sessions'));
  }
  function action(kind: CommandAction) {
    say('');
    if (kind === 'new') {
      void navigate({ to: ROUTES.home, search: { assistant: true, assistantProjectId: projectId ?? undefined } });
      return;
    }
    if (kind === 'sessions') {
      void openSessions();
      return;
    }
    if (kind === 'models') {
      if (model.current && !model.current.disabled) {
        const menu = model.current.closest<HTMLElement>('[popover]');
        if (menu && !menu.matches(':popover-open')) menu.showPopover();
        model.current.focus();
        model.current.showPicker();
      }
      return;
    }
    if (kind === 'skills') {
      void navigate({ to: ROUTES.skills });
      return;
    }
    if (kind === 'browser' && !c) {
      void navigate({ to: ROUTES.browser });
      return;
    }
    if (kind === 'agents') {
      controls.current?.openAgents();
      return;
    }
    if (!c) {
      say(kind === 'terminal' || kind === 'diff' ? C.workspaceNeeded : C.noModel);
      return;
    }
    if (kind === 'compact') {
      compact.mutate(c.id);
      return;
    }
    if (kind === 'fork' || kind === 'undo' || kind === 'redo') {
      history.current?.run(kind);
      return;
    }
    if (kind === 'browser') {
      openPanel(c.id, 'browser');
      home();
      return;
    }
    if (!inWorkspace(c)) {
      say(C.workspaceNeeded);
      return;
    }
    if (kind === 'terminal') openPanel(c.id, 'terminal');
    else openPanel(c.id, 'changes');
    home();
  }
  const slash = useCommands(input, text, setText, skillIds, setSkillIds, enabled, c, projectId, action, attachments);
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
    if (mention === undefined) return slash.keyDown(e);

    if (e.key === 'Escape') at(null);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const next = (position + (e.key === 'ArrowUp' ? -1 : 1) + results.length) % Math.max(1, results.length);
      choose(next);
      document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey && results.length)
      select(position);
    else return false;
    e.preventDefault();
    return true;
  }
  return {
    // 定时入口与会话操作相邻，保留末尾从协作向上到文字快照的键盘路径。
    menuItems(context: readonly AddMenuItem[]): AddMenuItem[] {
      if (!c || c.delegationParentId || c.archived) return [...context, ...items];
      return [
        { icon: 'clock', label: TABS_COPY.rules, onSelect: () => openPanel(c.id, 'rules') },
        ...context,
        ...items,
      ];
    },
    workspace: {
      icon: 'branch',
      label: workspaceLabel(c),
      onSelect: () => controls.current?.openWorkspace(),
    } satisfies AddMenuItem,
    start: () => show('collaboration'),
    keyDown,
    sync(el: HTMLTextAreaElement) {
      slash.sync(el);
      at(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
      choose(0);
      say('');
    },
    props: {
      ...slash.props,
      onBlur: () => {
        slash.props.onBlur();
        at(null);
      },
      ...(mention === undefined
        ? {}
        : { 'aria-controls': id, 'aria-activedescendant': results.length ? `${id}-${position}` : undefined }),
    },
    controls: enabled && (
      <>
        {(!header || !c) && (
          <DevelopmentControls
            key={c?.id}
            projectId={projectId}
            conversation={c}
            ref={controls}
            placement={header ? 'menu' : undefined}
          />
        )}
        {c && <HistoryActions key={`history-${c.id}`} conversation={c} ref={history} />}
      </>
    ),
    panel: (
      <>
        {slash.panel}
        {dialog === 'plan' && (
          <WorkspaceDialog source={c} initialProjectId={projectId} agentId={DevelopmentRole.Plan} close={close} />
        )}
        {dialog === 'collaboration' && (
          <StartCollaboration text={text} conversation={c} projectId={projectId} close={close} />
        )}
        {changeAgent.isError && <ErrorState error={changeAgent.error} />}
        {enabled && c && refs.length > 0 && (
          <fieldset className={s.tools} aria-label={C.ref}>
            {refs.map((ref, i) => {
              const label = ref.path + (ref.lines ? `:${ref.lines.from}-${ref.lines.to}` : '');
              return (
                <button
                  type="button"
                  key={label}
                  className="chip"
                  aria-label={C.remove(label)}
                  onClick={() => updateWorkbench(c.id, { refs: refs.filter((_, index) => index !== i) })}
                >
                  {label} ×
                </button>
              );
            })}
          </fieldset>
        )}
        {mention !== undefined && (
          <div className={s.suggestions}>
            <small>{C.choose}</small>
            {search.isPending ? (
              <span>{COMMON_COPY.loading}</span>
            ) : search.isError ? (
              <ErrorState error={search.error} />
            ) : results.length === 0 ? (
              <span>{C.suggestNone}</span>
            ) : null}
            <div id={id} role="listbox" aria-label={C.suggest}>
              {results.map((item, i) => (
                <button
                  type="button"
                  key={item.path}
                  id={`${id}-${i}`}
                  role="option"
                  aria-selected={i === position}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => select(i)}
                >
                  {item.path}
                  {item.directory ? '/' : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        {notice && (
          <span role="status">
            {notice}
            {notice === C.workspaceNeeded && (
              <button type="button" onClick={() => action('sessions')}>
                {C.newDev}
              </button>
            )}
          </span>
        )}
        {attach.isError && <ErrorState error={attach.error} />}
        {compact.isError && <ErrorState error={compact.error} />}
        {compact.isSuccess && <span role="status">{compact.data}</span>}
      </>
    ),
  };
}
