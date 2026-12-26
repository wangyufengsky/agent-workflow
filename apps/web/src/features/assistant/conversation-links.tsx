import { type AssistantConversationDTO, listWorkspaceFilesOp } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import styles from './assistant.module.css';
import { assistantFilesQuery } from './assistant.queries.ts';
import { generated, portablePath, repositoryRoot, rootKey } from './file-scope.ts';
import { type FileIndex, type FileTarget, indexFiles, resolveFile } from './message-links.ts';
import { openPanel, openWorkspaceTab, updateWorkbench } from './workspace-state.ts';

const Links = createContext<{ id?: string; index: FileIndex }>({ index: indexFiles([]) });
export const useMessageLinks = () => useContext(Links);

export function ConversationLinks({
  conversation: c,
  children,
}: {
  conversation: AssistantConversationDTO;
  children: ReactNode;
}) {
  const files = useQuery(assistantFilesQuery(c.id));
  const projects = useQuery({ ...projectsQuery, enabled: !!c.projectId && !c.workspace });
  const directory = c.workspace?.directory ?? projects.data?.find((p) => p.id === c.projectId)?.repoPath;
  const root = useMemo(() => repositoryRoot(c.projectId, c.workspace?.id), [c.projectId, c.workspace?.id]);
  const paths = useQuery({
    queryKey: ['file-index', c.id, root && rootKey(root)],
    enabled: !!root,
    queryFn: async () =>
      root ? (await callOperation(listWorkspaceFilesOp, { id: c.id, ...root, mode: 'paths' })).items : [],
  });
  const value = useMemo(() => {
    const targets: FileTarget[] = (files.data ?? []).map((f) => ({
      root: generated,
      path: portablePath(f.path),
      absolute: portablePath(f.absolutePath),
    }));
    if (root)
      for (const { path } of paths.data ?? [])
        targets.push({ root, path, absolute: directory && portablePath(directory) + '/' + path });
    return { id: c.id, index: indexFiles(targets) };
  }, [files.data, paths.data, root, c.id, directory]);
  return <Links.Provider value={value}>{children}</Links.Provider>;
}

export function FileLink({
  name,
  children,
  attachment = false,
}: {
  name: string;
  children: ReactNode;
  attachment?: boolean;
}) {
  const { id, index } = useMessageLinks();
  const navigate = useNavigate();
  const result = resolveFile(index, name);
  const matches = attachment
    ? result?.matches.filter((f) => 'source' in f.root && f.path === portablePath(name))
    : result?.matches;
  const target = matches?.[0];
  if (!id || !target || !matches || window.location.pathname === '/companion') return children;
  const ambiguous = matches.length > 1;
  return (
    <a
      href={ROUTES.home + '?conversation=' + encodeURIComponent(id)}
      className={styles.browserLink}
      title={attachment ? C.previewFile : ambiguous ? C.choosePath : (target.absolute ?? target.path)}
      aria-description={ambiguous ? C.choosePath : C.previewFile}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (ambiguous) {
          updateWorkbench(id, { query: target.path.split('/').at(-1) ?? target.path, locate: '' });
          openPanel(id, 'files');
        } else openWorkspaceTab(id, { kind: 'file', ...target.root, path: target.path, position: result?.position });
        if (window.location.pathname !== ROUTES.home) void navigate({ to: ROUTES.home, search: { conversation: id } });
      }}
    >
      {children}
    </a>
  );
}
