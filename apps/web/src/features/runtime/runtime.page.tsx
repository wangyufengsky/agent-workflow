import { OPENCODE_SUPPORTED_RANGE, RUNTIME_LOG_TAIL_DEFAULT, RuntimeStatus, STATUS_TONE } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { COMMON_COPY, formatDateTimeSeconds } from '../../copy/common.ts';
import { RUNTIME_COPY as C, CONNECTION_COPY, runtimeLabel } from '../../copy/runtime.ts';
import { AttemptView } from '../attempts/attempt-view.tsx';
import { CopyCommand } from '../onboarding/copy-command.tsx';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { DebugAttemptForm } from './debug-attempt-form.tsx';
import { OpencodeConnectionForm } from './opencode-connection.tsx';
import styles from './runtime.module.css';
import { runtimeLogsQuery, runtimeQuery, useRestartRuntime } from './runtime.queries.ts';
import { StoragePanel } from './storage-panel.tsx';

/** Line counts offered for the log tail. */
const LOG_TAILS = [200, 500, 2000] as const;

function LogsPanel() {
  const [tail, setTail] = useState<number>(RUNTIME_LOG_TAIL_DEFAULT);
  const logs = useQuery(runtimeLogsQuery(tail));
  return (
    <Panel
      title={C.logs}
      actions={
        <span className="row">
          <label className="hint nowrap" htmlFor="log-tail">
            {C.logsTail}
          </label>
          <select id="log-tail" className="select" value={tail} onChange={(e) => setTail(Number(e.target.value))}>
            {LOG_TAILS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <Button size="sm" icon="refresh" pending={logs.isFetching} onClick={() => void logs.refetch()}>
            {C.logsRefresh}
          </Button>
        </span>
      }
    >
      {logs.isError && <ErrorState error={logs.error} onRetry={() => void logs.refetch()} />}
      {logs.data?.file === null && <p className="hint">{C.logsEmpty}</p>}
      {logs.data !== undefined && logs.data.file !== null && (
        <div className="col">
          <span className="hint mono">{C.logsFile(logs.data.file)}</span>
          <pre className={styles.logs} data-testid="runtime-logs">
            {logs.data.lines.join('\n')}
          </pre>
        </div>
      )}
    </Panel>
  );
}

const route = getRouteApi(ROUTE_IDS.runtime);

function RuntimePanel() {
  const runtime = useQuery(runtimeQuery);
  const restart = useRestartRuntime();
  if (runtime.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (runtime.isError) return <ErrorState error={runtime.error} onRetry={() => void runtime.refetch()} />;
  const r = runtime.data;
  const external = r.status !== RuntimeStatus.NotInstalled && r.external;
  const hostable = r.status !== RuntimeStatus.NotInstalled && r.status !== RuntimeStatus.VersionMismatch;
  const canRestart =
    r.status === RuntimeStatus.Ready || r.status === RuntimeStatus.Crashed || r.status === RuntimeStatus.Stopped;
  return (
    <Panel
      title={C.opencode}
      actions={
        <span className="row">
          <StatusBadge tone={STATUS_TONE.runtime[r.status]} label={runtimeLabel(r)} />
          <Link to={ROUTES.environment}>{C.openOnboarding}</Link>
        </span>
      }
      footer={
        hostable ? (
          <span className="row">
            <Button icon="refresh" pending={restart.isPending} disabled={!canRestart} onClick={() => restart.mutate()}>
              {external ? C.reconnect : r.status === RuntimeStatus.Ready ? C.restart : C.start}
            </Button>
            <span className="hint">
              {external
                ? C.reconnectHint
                : r.status === RuntimeStatus.Ready
                  ? C.restartHint
                  : r.status === RuntimeStatus.Starting
                    ? C.startingHint
                    : C.startHint}
            </span>
          </span>
        ) : (
          <span className="hint">{external ? C.externalMismatch : C.notHostable}</span>
        )
      }
    >
      <dl className="kv" data-testid="runtime-details">
        {hostable && (
          <>
            <dt>{C.source}</dt>
            <dd>{external ? C.external : C.managed}</dd>
          </>
        )}
        {r.status !== RuntimeStatus.NotInstalled && r.version !== '' && (
          <>
            <dt>{C.version}</dt>
            <dd className="mono">{r.version}</dd>
          </>
        )}
        <dt>{C.supportedVersions}</dt>
        <dd className="mono">{OPENCODE_SUPPORTED_RANGE}</dd>
        {r.path !== undefined && (!external || r.status !== RuntimeStatus.Ready) && (
          <>
            <dt>{external ? C.url : C.path}</dt>
            <dd className="mono">{r.path}</dd>
          </>
        )}
        {r.status === RuntimeStatus.Ready && (
          <>
            <dt>{C.url}</dt>
            <dd className="mono">{r.url}</dd>
            <dt>{external ? C.connectedAt : C.startedAt}</dt>
            <dd>{formatDateTimeSeconds(r.startedAt)}</dd>
          </>
        )}
      </dl>
      {restart.isError && <ErrorState error={restart.error} />}
    </Panel>
  );
}

function ModelsPanel() {
  const environment = useQuery(environmentQuery);
  const projects = useQuery(projectsQuery);
  if (environment.data === undefined) return null;
  const { models, opencode } = environment.data;
  const projectNames = (ids: readonly string[]) => projects.data?.filter((p) => ids.includes(p.id)).map((p) => p.name);
  return (
    <Panel title={C.models}>
      {models.available.length > 0 ? (
        <div className="col">
          <span className="hint">{C.modelsCount(models.available.length)}</span>
          <ul className={styles.rows} data-testid="runtime-models">
            {models.available.map((m) => {
              const id = `${m.providerId}/${m.modelId}`;
              const onlyIn = m.projectIds.length > 0 ? projectNames(m.projectIds) : undefined;
              return (
                <li key={id}>
                  <span className="grow ellipsis">{m.name}</span>
                  <span className="mono hint ellipsis">{id}</span>
                  {id === models.defaultModel && <span className="chip">{C.defaultChip}</span>}
                  {onlyIn !== undefined && onlyIn.length > 0 && (
                    <span className="chip" title={C.onlyInHint}>
                      {C.onlyInChip(onlyIn.join('、'))}
                    </span>
                  )}
                  {m.contextLimit === null && (
                    <span className="chip" title={C.noContextHint}>
                      {C.noContextChip}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : opencode.status === RuntimeStatus.Ready ? (
        <>
          <p className="hint">{C.noModels}</p>
          <CopyCommand command="opencode auth login" />
        </>
      ) : (
        <p className="hint">{C.modelsPending}</p>
      )}
    </Panel>
  );
}

/** Runtime page (14 §1): the hosted opencode, its models, logs, storage (37) and, in development builds, the debug entry. */
export function RuntimePage() {
  const { attempt } = route.useSearch();
  const current = useQuery(runtimeQuery).data;
  const external = current?.status !== RuntimeStatus.NotInstalled && current?.external;
  const navigate = route.useNavigate();
  return (
    <div className="page narrow">
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{C.title}</h1>
          <p className="lede">{C.lede}</p>
        </div>
      </div>
      <div className="stack">
        <RuntimePanel />
        <Panel title={CONNECTION_COPY.title}>
          <OpencodeConnectionForm />
        </Panel>
        <ModelsPanel />
        {!external && <LogsPanel />}
        <StoragePanel />
        {import.meta.env.DEV && (
          <>
            <DebugAttemptForm onStarted={(id) => void navigate({ search: { attempt: id } })} />
            {attempt !== undefined && <AttemptView key={attempt} attemptId={attempt} />}
          </>
        )}
      </div>
    </div>
  );
}
