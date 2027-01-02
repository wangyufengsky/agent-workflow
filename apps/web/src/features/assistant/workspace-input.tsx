import {
  type AssistantConversationDTO,
  ATTACHMENTS_PER_INPUT_MAX,
  DevelopmentRole,
  GitTreeEntryType,
  type SnapshotProjectFileRequest,
  WORKSPACE_REFERENCES_MAX,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Fragment,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COLLABORATION_COPY as COL } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { SSH_COPY } from '../../copy/ssh.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { gitTreeQuery } from '../git/git.queries.ts';
import { useServerChoice } from '../ssh/server-choice.tsx';
import type { AddMenuItem } from './add-menu.tsx';
import { useUpdateConversation } from './assistant.queries.ts';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { DevelopmentControls, type DevelopmentHandle, workspaceLabel } from './development-controls.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { HistoryActions } from './history-actions.tsx';
import { StartCollaboration } from './session-start.tsx';
import { assistantDraftId, type ComposerSubmission } from './use-ask.ts';
import { type CommandAction, useCommands } from './use-commands.tsx';
import { workSelection } from './work-navigation.ts';
import s from './workspace.module.css';
import { useCompact } from './workspace-context.tsx';
import {
  addReference,
  addWorkReference,
  directoryQuery,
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
  submission: ComposerSubmission,
  model: RefObject<HTMLSelectElement | null>,
  pickFile: () => void,
  header?: RefObject<DevelopmentHandle | null>,
  addProjectFile?: (input: SnapshotProjectFileRequest) => void,
) {
  const navigate = useNavigate();
  const changeAgent = useUpdateConversation();
  const [dialog, show] = useState<'plan' | 'collaboration'>();
  const close = () => show(undefined);
  const draftId = assistantDraftId(c, projectId);
  useEffect(() => {
    const attach = () => {
      const field = input.current;
      if (!field || field.disabled || field.closest('[inert],[aria-hidden="true"]')) return;
      // 换页时主页与侧栏可能同时存在。文件选择框只能由当前输入框打开。
      const active = document.activeElement;
      if (active?.hasAttribute('data-assistant-input')) {
        if (active !== field) return;
      } else if (useUiStore.getState().assistantRecipient && field.closest('main')) return;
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
  const view = useWorkbench(draftId);
  useLayoutEffect(() => {
    if (view.composerSelection && input.current) {
      input.current.focus({ preventScroll: true });
      input.current.setSelectionRange(...view.composerSelection);
      updateWorkbench(draftId, { composerSelection: undefined });
    }
  }, [view.composerSelection, input, draftId]);
  const refs = view.refs ?? [];
  const id = useId();
  const client = useQueryClient();
  const [cursor, at] = useState<number | null>(null);
  const [active, choose] = useState(0);
  const workRefs = view.workRefs ?? [];
  const all = useQuery({ ...allCollaborationsQuery, enabled: false }).data?.items;
  const discussion = useMemo(() => {
    if (!c?.id || !all) return [];
    const groups = Map.groupBy(all, (item) => item.conversationId);
    const family = new Set([c.id]);
    for (const parent of family)
      for (const item of groups.get(parent) ?? [])
        if (item.kind === 'delegation' && !item.removed) family.add(item.childId);
    return all
      .filter((item) => family.has(item.conversationId))
      .flatMap((item) => (item.kind === 'specialist' ? [] : [workSelection(item)]));
  }, [all, c?.id]);
  const slash = useCommands(
    input,
    text,
    setText,
    skillIds,
    setSkillIds,
    enabled,
    c,
    projectId,
    action,
    submission,
    pickFile,
    () => controls.current?.openWorkspace(),
  );
  const mention =
    enabled && !slash.commandWithArguments && cursor !== null
      ? text.slice(0, cursor).match(/(?:^|\s)(@[^@\n]*)$/u)?.[1]
      : undefined;
  const query = mention?.slice(1) ?? '';
  const range = query.match(/:(\d+)(?:-(\d+))?$/);
  const needle = range ? query.slice(0, range.index) : query;
  const fileProjectId = !inWorkspace(c) ? (c?.projectId ?? projectId) : null;
  const hasFileSource = inWorkspace(c) || fileProjectId !== null;
  const draftSlash = needle.lastIndexOf('/');
  const draftDir = draftSlash >= 0 ? needle.slice(0, draftSlash) : '';
  const draftLeaf = (draftSlash >= 0 ? needle.slice(draftSlash + 1) : needle).toLowerCase();
  const search = useQuery({
    queryKey: inWorkspace(c)
      ? ['workspace', c.id, c.workspace.id, 'mention', needle]
      : c?.projectId
        ? ['workspace', c.id, 'project', c.projectId, 'mention', needle]
        : ['project-tree-mention', fileProjectId, draftDir, draftLeaf],
    enabled: mention !== undefined && hasFileSource,
    queryFn: async () => {
      if (inWorkspace(c)) return (await client.fetchQuery(filesQuery(c, '', needle || ' '))).items;
      if (c?.projectId)
        return (await client.fetchQuery(directoryQuery(c.id, { projectId: c.projectId }, '', needle || ' '))).items;
      if (!fileProjectId) return [];
      const entries = await client.fetchQuery(gitTreeQuery(fileProjectId, 'HEAD', draftDir));
      return entries
        .filter((entry) => entry.type !== GitTreeEntryType.Commit && entry.name.toLowerCase().includes(draftLeaf))
        .map((entry) => ({ path: entry.path, directory: entry.type === GitTreeEntryType.Tree }));
    },
  });
  const related =
    !mention || range ? [] : discussion.filter((item) => item.label.toLowerCase().includes(needle.toLowerCase()));
  const servers = useServerChoice(
    c,
    projectId,
    draftId,
    enabled && !c?.delegationParentId && !c?.archived,
    range ? undefined : mention,
  );
  if (servers.menu) items.push(servers.menu);
  const results = [...related, ...(search.data ?? []), ...servers.suggestions];
  const position = Math.max(0, Math.min(results.length - 1, active));
  function home() {
    if (c && window.location.pathname !== ROUTES.home)
      void navigate({ to: ROUTES.home, search: { conversation: c.id } });
  }
  function finishMention(end: number, token: string) {
    const current = input.current;
    if (current?.value.slice(0, end).endsWith(token))
      setText(current.value.slice(0, end - token.length) + current.value.slice(end));
    at(null);
    say('');
    current?.focus();
  }
  const attach = useMutation({
    mutationFn: async (path: string) => {
      if (cursor === null || !mention) return;
      const lines = range ? { from: Number(range[1]), to: Number(range[2] ?? range[1]) } : undefined;
      if (inWorkspace(c)) {
        if (refs.length >= WORKSPACE_REFERENCES_MAX) {
          say(ATTACHMENTS_COPY.tooManyRefs);
          return;
        }
        const file = await client.fetchQuery(fileQuery(c, path));
        if (file.kind !== 'text') {
          say(file.kind === 'large' ? C.large(file.size) : C.binary);
          return;
        }
        if (
          lines &&
          (lines.from < 1 || lines.to < lines.from || lines.to > file.content.replace(/\r?\n$/, '').split('\n').length)
        ) {
          say(C.invalid);
          return;
        }
        addReference(c.id, { workspaceId: c.workspace.id, path, version: file.version, ...(lines ? { lines } : {}) });
        finishMention(cursor, mention);
        return;
      }
      if (!fileProjectId || !addProjectFile) return;
      if (submission.attachmentIds.length >= ATTACHMENTS_PER_INPUT_MAX) {
        say(ATTACHMENTS_COPY.tooMany);
        return;
      }
      if (lines && lines.to < lines.from) {
        say(C.invalid);
        return;
      }
      addProjectFile({ projectId: fileProjectId, path, ...(lines ? { lines } : {}) });
      finishMention(cursor, mention);
    },
  });
  function select(i: number) {
    const item = results[i];
    if (!item || cursor === null || !mention) return;
    if ('server' in item) {
      finishMention(cursor, mention);
      servers.choose(item.server);
    } else if ('ref' in item) {
      if (c) addWorkReference(c.id, item);
      finishMention(cursor, mention);
    } else if (item.directory) {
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
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
    if (mention === undefined || (!hasFileSource && !discussion.length && !servers.suggestions.length))
      return slash.keyDown(e);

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
    items,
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
      'data-assistant-input': true,
      onBlur: (event: React.FocusEvent<HTMLTextAreaElement>) => {
        slash.props.onBlur(event);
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
        {servers.panel}
        {dialog === 'plan' && (
          <WorkspaceDialog source={c} initialProjectId={projectId} agentId={DevelopmentRole.Plan} close={close} />
        )}
        {dialog === 'collaboration' && (
          <StartCollaboration text={text} conversation={c} projectId={projectId} close={close} />
        )}
        {changeAgent.isError && <ErrorState error={changeAgent.error} />}
        {enabled && workRefs.length > 0 && (
          <fieldset className={s.tools} aria-label={COL.workSelection}>
            {workRefs.map(({ ref, label }, i) => (
              <button
                type="button"
                key={`${ref.kind}:${ref.id}`}
                className="chip"
                aria-label={C.remove(label)}
                title={label}
                onClick={() => updateWorkbench(draftId, { workRefs: workRefs.filter((_, index) => index !== i) })}
              >
                <span className="ellipsis">{label}</span> ×
              </button>
            ))}
          </fieldset>
        )}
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
        {mention !== undefined && (hasFileSource || discussion.length > 0 || servers.suggestions.length > 0) && (
          <div className={s.suggestions}>
            {hasFileSource && <small>{C.choose}</small>}
            {hasFileSource && search.isPending ? (
              <span>{COMMON_COPY.loading}</span>
            ) : search.isError ? (
              <ErrorState error={search.error} />
            ) : results.length === 0 ? (
              <span>{discussion.length ? COL.nothingFound : C.suggestNone}</span>
            ) : null}
            <div
              id={id}
              role="listbox"
              aria-label={inWorkspace(c) || (hasFileSource && discussion.length === 0) ? C.suggest : COL.chooseWork}
            >
              {results.map((item, i) => (
                <Fragment
                  key={
                    'server' in item ? item.server.id : 'ref' in item ? `${item.ref.kind}:${item.ref.id}` : item.path
                  }
                >
                  {i === 0 && related.length > 0 && <small>{COL.workGroup}</small>}
                  {i === related.length && related.length > 0 && (search.data?.length ?? 0) > 0 && (
                    <small>{C.files}</small>
                  )}
                  {i === results.length - servers.suggestions.length && <small>{SSH_COPY.title}</small>}
                  <button
                    type="button"
                    id={`${id}-${i}`}
                    role="option"
                    aria-selected={i === position}
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => select(i)}
                  >
                    {'server' in item
                      ? [item.server.environment, item.server.name, SSH_COPY.account(item.server)]
                          .filter(Boolean)
                          .join(' · ')
                      : 'ref' in item
                        ? item.label
                        : item.path + (item.directory ? '/' : '')}
                  </button>
                </Fragment>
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
        {compact.isSuccess && <span role="status">{C.compacted}</span>}
      </>
    ),
  };
}
