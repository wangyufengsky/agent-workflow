import {
  type AssistantConversationDTO,
  type AssistantWorkspaceDTO,
  type BusinessReference,
  DevelopmentWorkspaceKind,
  DevelopmentWorkspaceStatus,
  getWorkspaceChangesOp,
  getWorkspaceDiffOp,
  listWorkspaceFilesOp,
  readWorkspaceFileOp,
  SshActivityKind,
  sshInteractive,
  sshTransfer,
  type WorkReference,
  type WorkspaceDiffSide,
  type WorkspaceReference,
} from '@aw/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';

import type { NodeTab } from '../task-detail/node-tab.ts';
import { type FileRoot, parents, type RepositoryRoot, rootKey, treeKey } from './file-scope.ts';

export type ServerPanel = 'terminal' | 'shared' | 'files' | 'editor' | 'transfers';
type Panel = 'context' | 'files' | 'changes' | 'browser' | 'tools' | 'terminal' | 'tasks' | 'inbox' | 'collaboration';
type Position = { line: number; column: number };
type Location = { left: number; top: number; selection?: [number, number] };
export type WorkspaceTab = (
  | { kind: Exclude<Panel, 'terminal' | 'browser'> }
  | { kind: 'server'; id: string; title?: string | undefined; panel: ServerPanel; operationId?: string | undefined }
  | { kind: 'start'; id: string; input?: string }
  | { kind: 'terminal'; id?: string; font?: number; selectRunning?: boolean }
  | { kind: 'browser'; id?: string }
  | { kind: 'preview'; id: string }
  | {
      kind: 'task';
      id: string;
      title?: string | undefined;
      inboxId?: string | undefined;
      node?: { id: string; tab: NodeTab } | undefined;
    }
  | { kind: BusinessReference['kind']; id: string; title?: string | undefined; businessRef: BusinessReference }
  | { kind: 'delegation'; id: string; title?: string | undefined }
  | {
      kind: 'knowledge' | 'deck';
      id: string;
      title?: string | undefined;
      citation?: { turn: string; cite?: number | undefined } | undefined;
    }
  | { kind: 'replay'; taskId: string; id: string; frame?: number | null }
  | { kind: 'test'; taskId: string; id: string }
  | ({ kind: 'file'; path: string; position?: Position | undefined } & FileRoot)
  | ({ kind: 'diff'; path: string; side: WorkspaceDiffSide; turn?: boolean } & RepositoryRoot)
) & { scroll?: Location; recent?: number };

type View = {
  followed?: boolean;
  sshDraft?: { id: string; connectionId: string }[];

  tabs: WorkspaceTab[];
  active: string | null;
  open?: boolean;
  expanded?: boolean;
  diagnosticPaths?: string | undefined;
  diagnosticPath?: string;
  severity?: string;
  tree?: string[];
  query?: string;
  locate?: string;
  turn?: boolean;
  composerSelection?: [number, number] | undefined;
  refs?: WorkspaceReference[];
  workRefs?: WorkSelection[];
};
const AUTO_OPEN_KEY = 'aw.diff.autoOpen';
const AUTO_OPEN_MIN_WIDTH = 1180;
function readInitialAutoOpen(): boolean {
  if (typeof localStorage === 'undefined') return true;
  return localStorage.getItem(AUTO_OPEN_KEY) !== 'false';
}
type DiffPrefsState = {
  autoOpen: boolean;
  manuallyClosed: ReadonlySet<string>;
};
const useDiffPrefs = create<DiffPrefsState>(() => ({
  autoOpen: readInitialAutoOpen(),
  manuallyClosed: new Set(),
}));
/** 读取变更侧栏自动弹出偏好（默认开启）。 */
export function useDiffAutoOpen(): boolean {
  return useDiffPrefs((s) => s.autoOpen);
}
/** 更新并持久化变更侧栏自动弹出偏好。 */
export function setDiffAutoOpen(enabled: boolean): void {
  if (typeof localStorage !== 'undefined') localStorage.setItem(AUTO_OPEN_KEY, String(enabled));
  useDiffPrefs.setState({ autoOpen: enabled });
}
/** 记录用户在当前会话手动关闭过变更侧栏，避免本会话重复自动弹出。 */
export function markDiffManuallyClosed(conversationId: string): void {
  useDiffPrefs.setState((state) => {
    if (state.manuallyClosed.has(conversationId)) return state;
    const next = new Set(state.manuallyClosed);
    next.add(conversationId);
    return { manuallyClosed: next };
  });
}
/** 用户显式打开变更侧栏后清除手动关闭抑制。 */
export function clearDiffManuallyClosed(conversationId: string): void {
  useDiffPrefs.setState((state) => {
    if (!state.manuallyClosed.has(conversationId)) return state;
    const next = new Set(state.manuallyClosed);
    next.delete(conversationId);
    return { manuallyClosed: next };
  });
}

const useViews = create<Record<string, View>>(() => ({}));
const empty: View = { tabs: [], active: null };
export function useWorkbench(id: string) {
  return useViews((s) => s[id] ?? empty);
}
export function workbenchView(id: string) {
  return viewOf(id);
}
function viewOf(id: string) {
  return useViews.getState()[id] ?? empty;
}
export function updateWorkbench(id: string, patch: Partial<View>) {
  useViews.setState({ [id]: { ...viewOf(id), ...patch } });
}
export function tabKey(tab: WorkspaceTab): string {
  if ('taskId' in tab) return [tab.kind, tab.taskId, tab.id].join(':');
  if ('path' in tab) return [tab.kind, rootKey(tab), tab.path].join(':');
  return 'id' in tab && tab.id ? tab.kind + ':' + tab.id : tab.kind;
}
export function currentTab(view: View) {
  return view.tabs.find((t) => tabKey(t) === view.active);
}
export function useWorkspaceOpen(id: string | undefined) {
  return useViews((s) => !!id && s[id]?.open === true);
}
/** 只记录界面位置。资源重新进入时仍按真实标识读取。 */
export function useTabScroll(id: string) {
  return useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      const tab = currentTab(viewOf(id));
      if (!tab) return;
      const saved = tab.scroll;
      if (saved) {
        element.scrollTop = saved.top;
        element.scrollLeft = saved.left;
        if (saved.selection && element instanceof HTMLTextAreaElement) element.setSelectionRange(...saved.selection);
      }
      return () => {
        const scroll: Location = { top: element.scrollTop, left: element.scrollLeft };
        if (element instanceof HTMLTextAreaElement) scroll.selection = [element.selectionStart, element.selectionEnd];
        if (!saved && !scroll.top && !scroll.left && !scroll.selection) return;
        const view = viewOf(id);
        const index = view.tabs.findIndex((t) => tabKey(t) === tabKey(tab));
        const item = view.tabs[index];
        if (!item) return;
        updateWorkbench(id, { tabs: view.tabs.with(index, { ...item, scroll }) });
      };
    },
    [id],
  );
}
function setOpen(id: string, open: boolean) {
  localStorage.setItem(`aw.workbench.open.${id}`, String(open));
  updateWorkbench(id, open ? { open } : { open, expanded: false });
}
export function openWorkspaceTab(id: string, tab: WorkspaceTab) {
  const { tabs, active } = viewOf(id);
  const key = tabKey(tab);
  const next = tabs.slice();
  const index = next.findIndex((t) => tabKey(t) === key);
  const start = next.findIndex(
    (t) =>
      tabKey(t) === active &&
      (t.kind === 'start' ||
        (t.kind === 'preview' && tab.kind === 'test' && tab.taskId === t.id) ||
        (t.kind === tab.kind && (t.kind === 'terminal' || t.kind === 'browser') && !t.id)),
  );
  const item: WorkspaceTab = { ...next[index], ...tab, recent: Date.now() };
  const previous = next[index];
  if (previous?.kind === 'diff' && item.kind === 'diff' && (previous.side !== item.side || previous.turn !== item.turn))
    delete item.scroll;
  if (
    'businessRef' in tab ||
    (tab.kind === 'task' && (tab.inboxId || tab.node)) ||
    (tab.kind === 'knowledge' && tab.citation)
  )
    delete item.scroll;
  if (index >= 0) next[index] = item;
  if (start >= 0 && index !== start && tab.kind !== 'start') next.splice(start, 1, ...(index < 0 ? [item] : []));
  else if (index < 0) next.push(item);
  if (tab.kind === 'changes' || tab.kind === 'diff') clearDiffManuallyClosed(id);
  localStorage.setItem(`aw.workbench.open.${id}`, 'true');
  updateWorkbench(id, { tabs: next, active: key, open: true });
}
export function activateTab(id: string, tab: WorkspaceTab) {
  const key = tabKey(tab);
  const tabs = viewOf(id).tabs.map((t) => (tabKey(t) === key ? { ...t, recent: Date.now() } : t));
  if (tab.kind === 'changes' || tab.kind === 'diff') clearDiffManuallyClosed(id);
  updateWorkbench(id, { tabs, active: key, open: true });
  localStorage.setItem(`aw.workbench.open.${id}`, 'true');
}
export function closeTab(id: string, key: string) {
  const view = viewOf(id);
  const index = view.tabs.findIndex((t) => tabKey(t) === key);
  if (index < 0) return;
  const removed = view.tabs[index];
  if (removed && (removed.kind === 'changes' || removed.kind === 'diff')) markDiffManuallyClosed(id);
  const tabs = view.tabs.toSpliced(index, 1);
  const next = tabs[index] ?? tabs[index - 1];
  const active = view.active === key ? (next ? tabKey(next) : null) : view.active;
  updateWorkbench(id, { tabs, active });
  if (!tabs.length) setOpen(id, false);
}
export function closeOtherTabs(id: string, keepKey?: string) {
  const view = viewOf(id);
  const target = keepKey ?? view.active;
  if (!target) return;
  const kept = view.tabs.find((t) => tabKey(t) === target);
  if (!kept) return;
  if (view.tabs.some((t) => tabKey(t) !== target && (t.kind === 'changes' || t.kind === 'diff'))) {
    markDiffManuallyClosed(id);
  }
  updateWorkbench(id, { tabs: [kept], active: target });
}
export function closeTabsToRight(id: string, fromKey?: string) {
  const view = viewOf(id);
  const target = fromKey ?? view.active;
  if (!target) return;
  const index = view.tabs.findIndex((t) => tabKey(t) === target);
  if (index < 0 || index >= view.tabs.length - 1) return;
  const removed = view.tabs.slice(index + 1);
  if (removed.some((t) => t.kind === 'changes' || t.kind === 'diff')) {
    markDiffManuallyClosed(id);
  }
  const tabs = view.tabs.slice(0, index + 1);
  const active = tabs.some((t) => tabKey(t) === view.active) ? view.active : target;
  updateWorkbench(id, { tabs, active });
}
export function closeAllTabs(id: string) {
  const view = viewOf(id);
  if (view.tabs.some((t) => t.kind === 'changes' || t.kind === 'diff')) {
    markDiffManuallyClosed(id);
  }
  updateWorkbench(id, { tabs: [], active: null, expanded: false });
  setOpen(id, false);
}
export function moveTab(id: string, key: string, target: number) {
  const tabs = viewOf(id).tabs.slice();
  const index = tabs.findIndex((t) => tabKey(t) === key);
  if (index < 0 || target < 0 || target >= tabs.length || index === target) return;
  const [item] = tabs.splice(index, 1);
  if (item) tabs.splice(target, 0, item);
  updateWorkbench(id, { tabs });
}
export function newWorkspaceTab(id: string) {
  openWorkspaceTab(id, { kind: 'start', id: crypto.randomUUID() });
}
export function toggleWorkspace(id: string) {
  const { active, open } = viewOf(id);
  if (active) {
    if (open) markDiffManuallyClosed(id);
    setOpen(id, !open);
  } else newWorkspaceTab(id);
}
export function openPanel(id: string, panel: Panel | null) {
  if (!panel) {
    markDiffManuallyClosed(id);
    return setOpen(id, false);
  }
  const recent = viewOf(id)
    .tabs.filter((t) => t.kind === panel)
    .sort((a, b) => (b.recent ?? 0) - (a.recent ?? 0))[0];
  // 目录列表还在加载时，用户可以改从新标签页打开选择器。
  if (recent?.kind === 'terminal' && recent.selectRunning)
    return openWorkspaceTab(id, { kind: 'terminal', selectRunning: false });
  openWorkspaceTab(id, recent ?? { kind: panel });
}
export function draftServers(id: string) {
  return viewOf(id).sshDraft ?? [];
}

export function serverPanel(kind: SshActivityKind): ServerPanel {
  if (sshInteractive(kind)) return 'shared';
  if (sshTransfer(kind)) return 'transfers';
  if (kind === SshActivityKind.List || kind === SshActivityKind.Read || kind === SshActivityKind.Edit) return 'files';
  return 'terminal';
}
export function showServer(id: string, serverId: string, title?: string, panel?: ServerPanel, operationId?: string) {
  const saved = viewOf(id).tabs.find((t) => t.kind === 'server' && t.id === serverId);
  if (!panel && saved?.kind === 'server') return openWorkspaceTab(id, { ...saved, title });
  openWorkspaceTab(id, { kind: 'server', id: serverId, title, panel: panel ?? 'terminal', operationId });
}
export function followServer(
  id: string,
  serverId: string,
  title: string | undefined,
  kind: SshActivityKind,
  operationId: string,
) {
  if (viewOf(id).followed) return;
  updateWorkbench(id, { followed: true });
  showServer(id, serverId, title, serverPanel(kind), operationId);
}
export function followBrowser(id: string, tabId: string) {
  const view = viewOf(id);
  if (view.open === undefined) openWorkspaceTab(id, { kind: 'browser', id: tabId });
}
export function restoreWorkspace(id: string) {
  if (viewOf(id).open !== undefined) return;
  const preference = localStorage.getItem(`aw.workbench.open.${id}`) ?? localStorage.getItem('aw.workbench.open');
  if (preference === 'true') openPanel(id, 'context');
  else if (preference === 'false') updateWorkbench(id, { open: false });
  else if (preference === null && localStorage.getItem('aw.terminal.open') === 'true') openPanel(id, 'terminal');
}
/** 窄窗的工作台会遮住对话，引用文件或定位消息后先让出输入区。 */
export function revealConversation(id: string, source: HTMLElement | null) {
  const rail = source?.closest('aside');
  if (rail && getComputedStyle(rail).position === 'absolute') openPanel(id, null);
  else updateWorkbench(id, { expanded: false });
}
export type WorkSelection = { ref: WorkReference; label: string };
export function selectedWork(id: string) {
  return viewOf(id).workRefs ?? [];
}
export function addWorkReference(id: string, selection: WorkSelection) {
  const workRefs = selectedWork(id);
  // 翻页不覆盖已选位置。移除后可在新位置重新引用。
  if (workRefs.some(({ ref }) => ref.kind === selection.ref.kind && ref.id === selection.ref.id)) return;
  updateWorkbench(id, { workRefs: [...workRefs, selection] });
}
export function workspaceFiles(id: string) {
  return viewOf(id).refs ?? [];
}
export function addReference(id: string, ref: WorkspaceReference) {
  const refs = workspaceFiles(id).filter(
    (old) => old.path !== ref.path || old.lines?.from !== ref.lines?.from || old.lines?.to !== ref.lines?.to,
  );
  updateWorkbench(id, { refs: [...refs, ref], expanded: false });
}
export function openFile(id: string, path: string, position: Position | undefined, workspaceId: string) {
  openWorkspaceTab(id, { kind: 'file', path, workspaceId, position });
}
export function locateFile(id: string, root: FileRoot, path: string) {
  const tree = new Set(viewOf(id).tree);
  for (const parent of parents(path)) tree.add(treeKey(root, parent));
  updateWorkbench(id, { tree: [...tree], query: '', locate: treeKey(root, path) });
  openPanel(id, 'files');
}
export type DevelopmentConversation = AssistantConversationDTO & {
  workspace: NonNullable<AssistantConversationDTO['workspace']>;
};
export function inWorkspace(c: AssistantConversationDTO | undefined): c is DevelopmentConversation {
  return c?.workspace !== undefined;
}
export const workspaceKey = (c: DevelopmentConversation) => ['workspace', c.id, c.workspace.id] as const;
export const scope = (c: DevelopmentConversation) => ({ id: c.id, workspaceId: c.workspace.id });
export const directoryQuery = (id: string, root: RepositoryRoot, path: string, q = '') =>
  queryOptions({
    queryKey: ['workspace', id, rootKey(root), 'files', path, q],
    queryFn: () => callOperation(listWorkspaceFilesOp, { id, ...root, path, q }),
  });
export const filesQuery = (c: DevelopmentConversation, path: string, q = '') =>
  directoryQuery(c.id, { workspaceId: c.workspace.id }, path, q);
export const previewQuery = (id: string, root: FileRoot, path: string) =>
  queryOptions({
    queryKey: ['workspace', id, rootKey(root), 'file', path],
    queryFn: () => callOperation(readWorkspaceFileOp, { id, ...root, path }),
  });
export const fileQuery = (c: DevelopmentConversation, path: string) =>
  previewQuery(c.id, { workspaceId: c.workspace.id }, path);
export type DiffScope = { id: string; workspaceId: string } | { id: string; projectId: string };
export function diffScope(c: AssistantConversationDTO): DiffScope | undefined {
  if (c.workspace) return { id: c.id, workspaceId: c.workspace.id };
  if (c.projectId !== null) return { id: c.id, projectId: c.projectId };
  return undefined;
}
function diffScopeKey(target: DiffScope) {
  return 'workspaceId' in target
    ? (['workspace', target.id, target.workspaceId] as const)
    : (['workspace', target.id, `project:${target.projectId}`] as const);
}
export function offManagedBranch(workspace: AssistantWorkspaceDTO | undefined, branch: string | null | undefined) {
  return workspace?.kind === DevelopmentWorkspaceKind.Isolated && branch !== undefined && branch !== workspace.branch;
}
export const changesQuery = (c: AssistantConversationDTO) => {
  const target = diffScope(c);
  const ready = !c.workspace || c.workspace.status === DevelopmentWorkspaceStatus.Ready;
  return queryOptions({
    queryKey: target
      ? ([...diffScopeKey(target), 'changes'] as const)
      : (['workspace', c.id, 'none', 'changes'] as const),
    enabled: target !== undefined && ready,
    queryFn: () => {
      if (!target) throw new Error('Conversation has no diff scope');
      return callOperation(getWorkspaceChangesOp, target);
    },
  });
};
export const workspaceDiffQuery = (c: AssistantConversationDTO, path: string, side: WorkspaceDiffSide) => {
  const target = diffScope(c);
  return {
    queryKey: target
      ? ([...diffScopeKey(target), 'diff', side, path] as const)
      : (['workspace', c.id, 'none', 'diff', side, path] as const),
    queryFn: () => {
      if (!target) throw new Error('Conversation has no diff scope');
      return callOperation(getWorkspaceDiffOp, { ...target, path, side });
    },
  };
};
/** 直接开发会话在执行中或刚结束时新增改动文件，且未手动关闭、视口足够宽时自动打开变更侧栏。 */
export function useAutoOpenDiff(conversation: AssistantConversationDTO): void {
  const autoOpen = useDiffAutoOpen();
  const manuallyClosed = useDiffPrefs((s) => s.manuallyClosed.has(conversation.id));
  const isDirect = inWorkspace(conversation);
  const ready = isDirect && conversation.workspace.status === DevelopmentWorkspaceStatus.Ready;
  const changes = useQuery({
    ...changesQuery(conversation),
    enabled: ready && autoOpen,
  });
  const count = changes.data?.files.length;
  const prevCountRef = useRef<Map<string, number>>(new Map());
  const wasBusyRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    const id = conversation.id;
    const prevBusy = wasBusyRef.current.get(id) ?? false;
    wasBusyRef.current.set(id, conversation.busy);
    if (!isDirect || count === undefined) return;
    const prevCount = prevCountRef.current.get(id);
    prevCountRef.current.set(id, count);
    if (prevCount === undefined) return;
    if (count <= prevCount) return;
    if (!conversation.busy && !prevBusy) return;
    if (!autoOpen || manuallyClosed) return;
    if (typeof window === 'undefined' || window.innerWidth < AUTO_OPEN_MIN_WIDTH) return;
    const view = viewOf(id);
    const active = currentTab(view);
    if (view.open && (active?.kind === 'changes' || active?.kind === 'diff')) return;
    openPanel(id, 'changes');
  }, [conversation.id, conversation.busy, isDirect, count, autoOpen, manuallyClosed]);
}
