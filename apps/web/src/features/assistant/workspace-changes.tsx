import { getAssistantTurnDiffOp, getWorkspaceDiffOp, type WorkspaceChanges, type WorkspaceDiffSide } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { FileDiff } from '../../components/diff/diff-browser.tsx';
import { DiffView } from '../../components/diff/diff-view.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import s from './workspace.module.css';
import {
  changesQuery,
  currentTab,
  type DevelopmentConversation,
  openFile,
  openWorkspaceTab,
  scope,
  updateWorkbench,
  useTabScroll,
  useWorkbench,
  workspaceKey,
} from './workspace-state.ts';

type Props = { conversation: DevelopmentConversation };
type Change = WorkspaceChanges['files'][number] & { side: WorkspaceDiffSide };
const groups = ['staged', 'unstaged', 'untracked', 'deleted', 'renamed', 'conflict'] as const;
export function groupChanges(files: WorkspaceChanges['files']) {
  const result: Record<(typeof groups)[number], Change[]> = {
    staged: [],
    unstaged: [],
    untracked: [],
    deleted: [],
    renamed: [],
    conflict: [],
  };
  for (const file of files) {
    const code = file.code;
    if (code.includes('U') || code === 'DD' || code === 'AA') result.conflict.push({ ...file, side: 'conflict' });
    else if (code === '??') result.untracked.push({ ...file, side: 'unstaged' });
    else
      for (const side of ['staged', 'unstaged'] as const) {
        const status = code[side === 'staged' ? 0 : 1];
        if (status !== '.')
          result[status === 'D' ? 'deleted' : status === 'R' ? 'renamed' : side].push({ ...file, side });
      }
  }
  return result;
}
function AllChanges({ conversation: c }: Props) {
  const data = useQuery(changesQuery(c));
  const tab = currentTab(useWorkbench(c.id));
  const scroll = useTabScroll(c.id);
  const pick = tab?.kind === 'diff' ? tab : undefined;
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const sorted = groupChanges(data.data.files);
  const rows = groups.flatMap((key) => sorted[key]);
  const selected =
    rows.find((r) => r.path === pick?.path && r.side === pick.side) ?? rows.find((r) => r.path === pick?.path);
  return (
    <>
      <div className={s.list} ref={scroll}>
        <p>
          {data.data.branch ?? data.data.commit?.slice(0, 12) ?? C.detached} · {c.workspace.directory}
        </p>
        {!rows.length && <p className="hint">{C.clean}</p>}
        {rows.length > 0 && pick && !selected && <p className="hint">{C.cleanFile(pick.path)}</p>}
        {groups.map(
          (key) =>
            sorted[key].length > 0 && (
              <section key={key}>
                <strong>
                  {C[key]} · {sorted[key].length}
                </strong>
                {sorted[key].map((file) => (
                  <button
                    type="button"
                    key={file.side + file.path}
                    aria-pressed={file === selected}
                    onClick={() =>
                      openWorkspaceTab(c.id, {
                        kind: 'diff',
                        workspaceId: c.workspace.id,
                        path: file.path,
                        side: file.side,
                        turn: false,
                      })
                    }
                  >
                    <code>{file.code}</code> {file.oldPath && file.side === 'staged' ? `${file.oldPath} → ` : ''}
                    {file.path}
                    {(key === 'deleted' || key === 'renamed') && <span> · {C[file.side]}</span>}
                    {file.original && <small> · {C.original}</small>}
                  </button>
                ))}
              </section>
            ),
        )}
      </div>
      {selected && (
        <div className={s.patch}>
          <div className={s.tools}>
            <strong>{selected.path}</strong>
            {(selected.side === 'conflict' || !selected.code.includes('D')) && (
              <button
                type="button"
                className="btn sm"
                onClick={() => openFile(c.id, selected.path, undefined, c.workspace.id)}
              >
                {C.showFile}
              </button>
            )}
          </div>
          {selected.side === 'conflict' && <p className="hint">{C.ours}</p>}
          <FileDiff
            mode="unified"
            path={selected.path}
            query={(path) => ({
              queryKey: [...workspaceKey(c), 'diff', selected.side, path],
              queryFn: () => callOperation(getWorkspaceDiffOp, { ...scope(c), path, side: selected.side }),
            })}
          />
        </div>
      )}
    </>
  );
}
export function useTurnChanges(c: DevelopmentConversation) {
  return useQuery({
    queryKey: [...workspaceKey(c), 'turn', c.usage.latest?.id],
    queryFn: () => callOperation(getAssistantTurnDiffOp, { id: c.id }),
  });
}
function TurnChanges({ conversation: c }: Props) {
  const turn = useTurnChanges(c);
  const tab = currentTab(useWorkbench(c.id));
  const scroll = useTabScroll(c.id);
  const pick = tab?.kind === 'diff' ? tab : undefined;
  if (turn.isError) return <ErrorState error={turn.error} onRetry={() => void turn.refetch()} />;
  if (turn.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const { files, turnId } = turn.data;
  const selected = files.find((f) => f.path === pick?.path) ?? files[0];
  if (!selected) return <p className="hint">{C.emptyTurn}</p>;
  return (
    <>
      <div className={s.list} ref={scroll}>
        {turnId !== null && <strong>{C.turnId(turnId)}</strong>}
        {files.map((file) => (
          <button
            type="button"
            key={file.path}
            aria-pressed={file === selected}
            onClick={() =>
              openWorkspaceTab(c.id, {
                kind: 'diff',
                workspaceId: c.workspace.id,
                path: file.path,
                side: 'unstaged',
                turn: true,
              })
            }
          >
            {file.path}
          </button>
        ))}
      </div>
      <div className={s.patch}>
        <button
          type="button"
          className="btn sm"
          onClick={() => openFile(c.id, selected.path, undefined, c.workspace.id)}
        >
          {C.showFile}
        </button>
        <DiffView mode="unified" file={selected} />
      </div>
    </>
  );
}
export function WorkspaceChangesPane({ conversation: c }: Props) {
  const view = useWorkbench(c.id);
  const tab = currentTab(view);
  const turn = tab?.kind === 'diff' ? !!tab.turn : !!view.turn;
  const select = (turn: boolean) =>
    tab?.kind === 'diff' ? openWorkspaceTab(c.id, { ...tab, turn }) : updateWorkbench(c.id, { turn });
  return (
    <div className={s.column}>
      <div className={s.tools}>
        <button type="button" className="btn sm" aria-pressed={!turn} onClick={() => select(false)}>
          {C.workspace}
        </button>
        <button type="button" className="btn sm" aria-pressed={turn} onClick={() => select(true)}>
          {C.turn}
        </button>
      </div>
      <p className="hint">{C.changeHint}</p>
      {turn ? <TurnChanges conversation={c} /> : <AllChanges conversation={c} />}
    </div>
  );
}
