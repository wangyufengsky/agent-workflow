import {
  type AssistantConversationDTO,
  getWorkspaceChangesOp,
  listWorkspaceFilesOp,
  readWorkspaceFileOp,
  type WorkspaceDiffSide,
  type WorkspaceReference,
} from '@aw/shared';
import { queryOptions } from '@tanstack/react-query';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';

type Panel = 'context' | 'files' | 'changes' | 'browser' | 'tools';
type View = {
  panel?: Panel | null;
  terminal?: boolean;
  expanded?: boolean;
  previewTask?: string;
  path?: string | null;
  position?: { line: number; column: number } | undefined;
  diagnosticPaths?: string | undefined;
  tree?: string[];
  locate?: string;
  change?: { path: string; side: WorkspaceDiffSide } | null;
  turn?: boolean;
  refs?: WorkspaceReference[];
};
const useViews = create<Record<string, View>>(() => ({}));
const empty: View = {};
export function useWorkbench(id: string) {
  return useViews((s) => s[id] ?? empty);
}
export function updateWorkbench(id: string, patch: View) {
  useViews.setState((state) => ({ [id]: { ...state[id], ...patch } }));
  if (patch.panel !== undefined) localStorage.setItem('aw.workbench.open', String(patch.panel !== null));
  if (patch.terminal !== undefined) localStorage.setItem('aw.terminal.open', String(patch.terminal));
}
export function openPanel(id: string, panel: Panel | null) {
  updateWorkbench(id, { panel, previewTask: '', expanded: false });
}
/** 窄窗的工作台会遮住对话，引用文件或定位消息后先让出输入区。 */
export function revealConversation(id: string, source: HTMLElement | null) {
  const rail = source?.closest('aside');
  if (rail && getComputedStyle(rail).position === 'absolute') openPanel(id, null);
  else updateWorkbench(id, { expanded: false });
}
export function workspaceFiles(id: string) {
  return useViews.getState()[id]?.refs ?? [];
}
export function addReference(id: string, ref: WorkspaceReference) {
  const refs = workspaceFiles(id).filter(
    (old) => old.path !== ref.path || old.lines?.from !== ref.lines?.from || old.lines?.to !== ref.lines?.to,
  );
  updateWorkbench(id, { refs: [...refs, ref], expanded: false });
}
export function openFile(id: string, path: string, position?: { line: number; column: number }) {
  const parts = path.split('/');
  const tree = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
  updateWorkbench(id, { panel: 'files', previewTask: '', path, tree, position, locate: '' });
}
export type DevelopmentConversation = AssistantConversationDTO & {
  workspace: NonNullable<AssistantConversationDTO['workspace']>;
};
export function inWorkspace(c: AssistantConversationDTO | undefined): c is DevelopmentConversation {
  return c?.workspace !== undefined;
}
export const workspaceKey = (c: DevelopmentConversation) => ['workspace', c.id, c.workspace.id] as const;
export const scope = (c: DevelopmentConversation) => ({ id: c.id, workspaceId: c.workspace.id });
export const filesQuery = (c: DevelopmentConversation, path: string, q = '') =>
  queryOptions({
    queryKey: [...workspaceKey(c), 'files', path, q],
    queryFn: () => callOperation(listWorkspaceFilesOp, { ...scope(c), path, q }),
  });
export const fileQuery = (c: DevelopmentConversation, path: string) =>
  queryOptions({
    queryKey: [...workspaceKey(c), 'file', path],
    queryFn: () => callOperation(readWorkspaceFileOp, { ...scope(c), path }),
  });
export const changesQuery = (c: DevelopmentConversation) =>
  queryOptions({
    queryKey: [...workspaceKey(c), 'changes'],
    queryFn: () => callOperation(getWorkspaceChangesOp, scope(c)),
  });
