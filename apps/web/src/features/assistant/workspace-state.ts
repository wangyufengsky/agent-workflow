import {
  type AssistantConversationDTO,
  getWorkspaceChangesOp,
  listWorkspaceFilesOp,
  readWorkspaceFileOp,
  type WorkspaceDiffSide,
  type WorkspaceReference,
} from '@aw/shared';
import { queryOptions } from '@tanstack/react-query';
import { useCallback } from 'react';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';

import { type FileRoot, parents, type RepositoryRoot, rootKey, treeKey } from './file-scope.ts';

type Panel =
  | 'context'
  | 'files'
  | 'changes'
  | 'browser'
  | 'tools'
  | 'terminal'
  | 'tasks'
  | 'inbox'
  | 'collaboration'
  | 'rules';
type Position = { line: number; column: number };
type Location = { left: number; top: number; selection?: [number, number] };
export type WorkspaceTab = (
  | { kind: Exclude<Panel, 'terminal' | 'browser'> }
  | { kind: 'start'; id: string; input?: string }
  | { kind: 'terminal'; id?: string; font?: number }
  | { kind: 'browser'; id?: string }
  | { kind: 'preview'; id: string }
  | { kind: 'task'; id: string; title?: string | undefined; inboxId?: string | undefined }
  | { kind: 'exchange'; id: string }
  | { kind: 'ruleRun'; id: string; ruleId: string }
  | { kind: 'delegation'; id: string; title?: string | undefined }
  | {
      kind: 'knowledge' | 'deck';
      id: string;
      title?: string | undefined;
      pageId?: string | undefined;
      citation?: { turnId: string; index: number } | undefined;
    }
  | { kind: 'replay'; taskId: string; id: string; frame?: number | null }
  | { kind: 'test'; taskId: string; id: string }
  | ({ kind: 'file'; path: string; position?: Position | undefined } & FileRoot)
  | { kind: 'diff'; path: string; workspaceId: string; side: WorkspaceDiffSide; turn?: boolean }
) & { scroll?: Location; recent?: number };

type View = {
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
  refs?: WorkspaceReference[];
};
const useViews = create<Record<string, View>>(() => ({}));
const empty: View = { tabs: [], active: null };
export function useWorkbench(id: string) {
  return useViews((s) => s[id] ?? empty);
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
  if (tab.kind === 'task' && tab.inboxId) delete item.scroll;
  if (index >= 0) next[index] = item;
  if (start >= 0 && index !== start && tab.kind !== 'start') next.splice(start, 1, ...(index < 0 ? [item] : []));
  else if (index < 0) next.push(item);
  localStorage.setItem(`aw.workbench.open.${id}`, 'true');
  updateWorkbench(id, { tabs: next, active: key, open: true });
}
export function activateTab(id: string, tab: WorkspaceTab) {
  const key = tabKey(tab);
  const tabs = viewOf(id).tabs.map((t) => (tabKey(t) === key ? { ...t, recent: Date.now() } : t));
  updateWorkbench(id, { tabs, active: key, open: true });
  localStorage.setItem(`aw.workbench.open.${id}`, 'true');
}
export function closeTab(id: string, key: string) {
  const view = viewOf(id);
  const index = view.tabs.findIndex((t) => tabKey(t) === key);
  if (index < 0) return;
  const tabs = view.tabs.toSpliced(index, 1);
  const next = tabs[index] ?? tabs[index - 1];
  const active = view.active === key ? (next ? tabKey(next) : null) : view.active;
  updateWorkbench(id, { tabs, active });
  if (!tabs.length) setOpen(id, false);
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
  if (active) setOpen(id, !open);
  else newWorkspaceTab(id);
}
export function openPanel(id: string, panel: Panel | null) {
  if (!panel) return setOpen(id, false);
  const recent = viewOf(id)
    .tabs.filter((t) => t.kind === panel)
    .sort((a, b) => (b.recent ?? 0) - (a.recent ?? 0))[0];
  openWorkspaceTab(id, recent ?? { kind: panel });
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
export const changesQuery = (c: DevelopmentConversation) =>
  queryOptions({
    queryKey: [...workspaceKey(c), 'changes'],
    queryFn: () => callOperation(getWorkspaceChangesOp, scope(c)),
  });
