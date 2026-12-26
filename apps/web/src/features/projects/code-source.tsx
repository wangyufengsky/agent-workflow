import {
  type AssistantWorkspaceDTO,
  type CodeLocation,
  DevelopmentWorkspaceKind,
  DevelopmentWorkspaceStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { CODE_SOURCE_COPY as C } from '../../copy/code-source.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { developmentWorkspacesQuery } from './projects.queries.ts';

export type CodeChoice = { projectId: string; workspaceId: string | null };

type Option = { id: string; label: string; disabled: boolean };

/** 主目录信息在顶层。直接开发会话保留其登记 ID，用户主动选择主目录则明确传 main。 */
export function useCodeSource(
  projectId: string | null | undefined,
  choice?: CodeChoice,
  active?: AssistantWorkspaceDTO,
) {
  const current = active?.projectId === projectId ? active : undefined;
  const id = choice && choice.projectId === projectId ? choice.workspaceId : current?.id;
  const location = !projectId ? {} : id ? { workspaceId: id } : { main: true as const };
  const list = useQuery(developmentWorkspacesQuery(projectId ?? ''));
  const data = list.data;
  const main = data ? `${C.main} · ${C.branch(data.branch)}` : C.main;
  const options: Option[] = [{ id: '', label: main, disabled: false }];
  if (current?.kind === DevelopmentWorkspaceKind.Direct && data) {
    options.push({
      id: current.id,
      label: [C.current, main, C.workspace(current.id)].join(' · '),
      disabled:
        current.status !== DevelopmentWorkspaceStatus.Ready ||
        current.directory !== data.directory ||
        (!data.trusted && data.configSources.length > 0),
    });
  }
  for (const w of data?.items ?? []) {
    options.push({
      id: w.id,
      label: [w.id === current?.id && C.current, C.branch(w.branch), C.workspace(w.id)].filter(Boolean).join(' · '),
      disabled: w.status !== DevelopmentWorkspaceStatus.Ready || (!w.trusted && w.configSources.length > 0),
    });
  }
  const selected = options.find((w) => w.id === (id ?? ''));
  const loading = list.isPending || list.isFetching;
  const problem = !projectId
    ? undefined
    : loading
      ? C.loading
      : list.isError
        ? C.unavailableList
        : !selected || selected.disabled
          ? C.reselect
          : undefined;
  if (id && !selected) options.push({ id, label: C.workspace(id), disabled: true });
  return { projectId, location, options, problem, loading, list };
}

export function CodeSourcePicker({
  source,
  onChange,
}: {
  source: ReturnType<typeof useCodeSource>;
  onChange: (choice: CodeChoice) => void;
}) {
  const { projectId, location, options, loading, list } = source;
  if (!projectId) return null;
  return (
    <div className="field" data-testid="code-source">
      <label className="field">
        <span className="label">{C.label}</span>
        <select
          className="select"
          value={location.workspaceId ?? ''}
          disabled={loading || list.isError}
          onChange={(e) => onChange({ projectId, workspaceId: e.target.value || null })}
        >
          {options.map((option) => (
            <option key={option.id} value={option.id} disabled={option.disabled}>
              {option.label}
              {option.disabled && list.isSuccess && !loading && ` · ${C.unavailable}`}
            </option>
          ))}
        </select>
      </label>
      {list.isError && (
        <Button size="sm" pending={list.isFetching} onClick={() => void list.refetch()}>
          {COMMON_COPY.retry}
        </Button>
      )}
    </div>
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
