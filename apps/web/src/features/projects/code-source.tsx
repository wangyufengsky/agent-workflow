import {
  type AssistantWorkspaceDTO,
  type CodeLocation,
  DevelopmentWorkspaceKind,
  DevelopmentWorkspaceStatus,
  listDevelopmentWorkspacesOp,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { CODE_SOURCE_COPY as C } from '../../copy/code-source.ts';

export type CodeChoice = { projectId: string; workspaceId: string | null };

/** 选择随项目隔离。原工作区失效时保留旧 ID，必须由用户选择新来源。 */
export function codeSource(projectId: string | null | undefined, choice?: CodeChoice, active?: AssistantWorkspaceDTO) {
  if (!projectId) return {};
  const id = choice?.projectId === projectId ? choice.workspaceId : active?.projectId === projectId ? active.id : null;
  return id ? { workspaceId: id } : { main: true as const };
}

export function CodeSourcePicker({
  projectId,
  workspaceId,
  current,
  onChange,
}: {
  projectId: string;
  workspaceId?: string | undefined;
  current?: AssistantWorkspaceDTO | undefined;
  onChange: (choice: CodeChoice) => void;
}) {
  const list = useQuery({
    queryKey: ['development', 'workspaces', projectId, null],
    queryFn: () => callOperation(listDevelopmentWorkspacesOp, { projectId }),
  });
  const items = (list.data?.items ?? []).filter(
    (w) => w.kind === DevelopmentWorkspaceKind.Isolated || w.id === workspaceId || w.id === current?.id,
  );
  const main = list.data ? `${C.main} · ${C.branch(list.data.branch)}` : C.main;
  return (
    <label className="field" data-testid="code-source">
      <span className="label">{C.label}</span>
      <select
        className="select"
        value={workspaceId ?? ''}
        onChange={(e) => onChange({ projectId, workspaceId: e.target.value || null })}
      >
        <option value="">{main}</option>
        {workspaceId && !items.some((w) => w.id === workspaceId) && (
          <option value={workspaceId} disabled>
            {C.workspace(workspaceId)} · {list.isPending ? C.loading : C.unavailable}
          </option>
        )}
        {items.map((w) => {
          const disabled = w.status !== DevelopmentWorkspaceStatus.Ready || (!w.trusted && w.configSources.length > 0);
          return (
            <option key={w.id} value={w.id} disabled={disabled}>
              {[
                w.id === current?.id && C.current,
                w.kind === DevelopmentWorkspaceKind.Direct && C.main,
                C.branch(w.branch),
                C.workspace(w.id),
                disabled && C.unavailable,
              ]
                .filter(Boolean)
                .join(' · ')}
            </option>
          );
        })}
      </select>
      {list.isError && <span className="hint">{C.unavailableList}</span>}
    </label>
  );
}

export function WorkspaceSource({ id, location }: { id?: string | undefined; location?: CodeLocation | undefined }) {
  const source = id ? C.field(id) : null;
  const version = location
    ? [C.atLaunch, C.branch(location.branch), location.head?.slice(0, 12) ?? C.unborn].join(' · ')
    : null;
  if (!source && !version) return null;
  return (
    <span className="hint" title={[id, location?.head].filter(Boolean).join(' · ')}>
      {[source, version].filter(Boolean).join(' · ')}
    </span>
  );
}
