import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { assistantFilesQuery } from './assistant.queries.ts';
import { draggableFile, QuoteButton } from './conversation-references.tsx';
import { type FileRoot, generatedEntries, parents, treeKey } from './file-scope.ts';
import s from './workspace.module.css';
import { directoryQuery, openWorkspaceTab, updateWorkbench, useWorkbench } from './workspace-state.ts';

function rootLabel(root: FileRoot) {
  return 'source' in root ? C.generated : 'projectId' in root ? C.projectFiles : C.workspaceFiles;
}
type Props = { id: string; root: FileRoot; selected?: string; q?: string };
type Branch = Props & { path: string; tree: string[]; expand: (next: string[]) => void };

function Directory(props: Branch) {
  const { id, root, path, q = '' } = props;
  if ('source' in root) return <GeneratedDirectory {...props} />;
  return <RepositoryDirectory {...props} options={directoryQuery(id, root, path, q)} />;
}

function GeneratedDirectory(props: Branch) {
  const data = useQuery({
    ...assistantFilesQuery(props.id),
    select: (files) => generatedEntries(files, props.path, props.q ?? ''),
  });
  return <Entries {...props} result={data} />;
}
function RepositoryDirectory({ options, ...props }: Branch & { options: ReturnType<typeof directoryQuery> }) {
  const data = useQuery(options);
  return <Entries {...props} result={data} />;
}
function Entries({
  result,
  ...props
}: Branch & {
  result: UseQueryResult<{ items: { path: string; directory: boolean }[] }>;
}) {
  const { id, root, tree, expand, selected, q } = props;
  const locate = useWorkbench(id).locate;
  const highlight = useCallback(
    (node: HTMLButtonElement | null) => {
      if (!node) return;
      if (!selected) {
        node.focus();
        updateWorkbench(id, { locate: '' });
      }
      node.scrollIntoView({ block: 'nearest' });
    },
    [id, selected],
  );
  if (result.isError) return <ErrorState error={result.error} onRetry={() => void result.refetch()} />;
  if (result.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (!result.data.items.length) return <p className="hint">{C.empty}</p>;
  return (
    <ul className={s.tree}>
      {result.data.items.map((item) => {
        const key = treeKey(root, item.path);
        const opened = tree.includes(key);
        const active = selected === item.path;
        return (
          <li key={key}>
            <div className={s.fileRow}>
              <button
                type="button"
                title={item.path}
                {...(!item.directory && draggableFile(id, root, item.path))}
                aria-current={active || undefined}
                ref={active || (!selected && locate === key) ? highlight : undefined}
                aria-expanded={item.directory ? opened : undefined}
                onClick={() => {
                  if (item.directory) expand(opened ? tree.filter((p) => p !== key) : [...tree, key]);
                  else openWorkspaceTab(id, { kind: 'file', ...root, path: item.path });
                }}
              >
                {item.directory && <span aria-hidden="true">{opened ? '▾ ' : '▸ '}</span>}
                {q ? item.path : item.path.split('/').at(-1)}
              </button>
              {!item.directory && (
                <QuoteButton
                  className={s.quoteFile}
                  label={ASSISTANT_COPY.context.quoteFile(item.path)}
                  citation={{ kind: 'file', root, path: item.path }}
                />
              )}
            </div>
            {item.directory && opened && <Directory {...props} path={item.path} />}
          </li>
        );
      })}
    </ul>
  );
}

export function FileTree(props: Props) {
  const { id, root, selected } = props;
  const view = useWorkbench(id);
  // 预览中的目录随标签打开；不覆盖用户在「文件」标签里展开的目录。
  const [local, setLocal] = useState(() => parents(selected ?? '').map((path) => treeKey(root, path)));
  return (
    <>
      <h3 className={s.rootLabel}>{rootLabel(root)}</h3>
      <Directory
        {...props}
        path=""
        tree={selected ? local : (view.tree ?? [])}
        expand={selected ? setLocal : (tree) => updateWorkbench(id, { tree })}
      />
    </>
  );
}
