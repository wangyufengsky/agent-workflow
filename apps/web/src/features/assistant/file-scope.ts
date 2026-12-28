import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';

export type RepositoryRoot = { workspaceId: string } | { projectId: string };
export type FileRoot = RepositoryRoot | { source: 'conversation' };
export const generated = { source: 'conversation' } as const;

export function rootLabel(root: FileRoot) {
  return 'source' in root ? C.generated : 'projectId' in root ? C.projectFiles : C.workspaceFiles;
}

export function repositoryRoot(projectId: string | null, workspaceId: string | undefined): RepositoryRoot | undefined {
  if (workspaceId) return { workspaceId };
  return projectId ? { projectId } : undefined;
}

export function rootKey(root: FileRoot) {
  if ('workspaceId' in root) return root.workspaceId;
  return 'projectId' in root ? 'project:' + root.projectId : 'conversation';
}

export function treeKey(root: FileRoot, path: string) {
  return rootKey(root) + '/' + path;
}

export function parents(path: string) {
  const parts = path.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

export const portablePath = (path: string) => path.replaceAll('\\', '/');

/** 对话附件是扁平清单；目录来自实际相对路径，搜索结果保留完整路径。 */
export function generatedEntries(files: readonly { path: string }[], directory: string, q: string) {
  const prefix = directory ? directory + '/' : '';
  const items = new Map<string, boolean>();
  for (const file of files) {
    const path = portablePath(file.path);
    if (q) {
      if (path.toLowerCase().includes(q.toLowerCase())) items.set(path, false);
    } else if (path.startsWith(prefix)) {
      const end = path.indexOf('/', prefix.length);
      items.set(end < 0 ? path : path.slice(0, end), end >= 0);
    }
  }
  return {
    items: Array.from(items, ([path, directory]) => ({ path, directory })).sort(
      (a, b) => Number(b.directory) - Number(a.directory),
    ),
  };
}
