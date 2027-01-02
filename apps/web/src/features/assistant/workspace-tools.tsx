import {
  changeHostSelectionOp,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  ExternalMcpStatus,
  type HostSelection,
  HostSelectionKind as Kind,
  opencodeToolName,
  PermissionMode,
  type WorkspaceDiagnosticsDTO,
  workspaceDiagnosticsOp,
  type workspaceMcpInputSchema,
  workspaceToolsOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_SETTINGS_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMAND_COPY } from '../../copy/commands.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERMISSIONS_COPY } from '../../copy/permissions.ts';
import { useUpdateConversation } from './assistant.queries.ts';
import s from './development.module.css';
import { HostReason, HostTools } from './host-tools.tsx';
import panel from './workspace.module.css';
import {
  type DevelopmentConversation,
  openFile,
  openPanel,
  updateWorkbench,
  useTabScroll,
  useWorkbench,
  workspaceKey,
} from './workspace-state.ts';

function Reports({ c, reports }: { c: DevelopmentConversation; reports: WorkspaceDiagnosticsDTO['reports'] }) {
  const { diagnosticPath, severity = '' } = useWorkbench(c.id);
  const client = useQueryClient();
  if (!reports.length) return <p className="hint">{C.noServer}</p>;
  const files = [...new Set(reports.map((row) => row.path))];
  const filter = diagnosticPath && files.includes(diagnosticPath) ? diagnosticPath : '';
  const rows = reports.filter((r) => filter === '' || r.path === filter);
  const go = (path: string, line: number, column: number) => {
    void client.invalidateQueries({ queryKey: [...workspaceKey(c), 'file', path] });
    openFile(c.id, path, { line, column }, c.workspace.id);
  };
  return (
    <>
      <div className={s.row}>
        <select
          className="input"
          aria-label={C.filter}
          value={filter}
          onChange={(e) => updateWorkbench(c.id, { diagnosticPath: e.target.value })}
        >
          <option value="">
            {C.filter} · {C.all}
          </option>
          {files.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <select
          className="input"
          aria-label={C.severity}
          value={severity}
          onChange={(e) => updateWorkbench(c.id, { severity: e.target.value })}
        >
          <option value="">
            {C.severity} · {C.all}
          </option>
          {Object.entries(C.severities).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {rows.map((row) => {
        const items = row.items.filter((entry) => !severity || entry.severity === severity);
        return (
          <div className={s.block} key={row.path + ':' + row.server}>
            <strong>
              {row.path} · {row.server}
            </strong>
            {row.problem ? (
              <span role="alert">{row.problem}</span>
            ) : !row.items.length ? (
              <span>{C.clear}</span>
            ) : !items.length ? (
              <span>{C.noMatch}</span>
            ) : (
              items.map(({ message, severity, line, column }) => (
                <div key={line + ':' + column + ':' + severity + message}>
                  <Button size="sm" variant="ghost" onClick={() => go(row.path, line, column)}>
                    {C.severities[severity]} · {C.locationLabel(line, column)}
                  </Button>
                  <div>{message}</div>
                </div>
              ))
            )}
          </div>
        );
      })}
    </>
  );
}
function Diagnostics({ c }: { c: DevelopmentConversation }) {
  const { tabs, diagnosticPaths } = useWorkbench(c.id);
  const file = tabs
    .filter((t) => t.kind === 'file' && 'workspaceId' in t && t.workspaceId === c.workspace.id)
    .sort((a, b) => (b.recent ?? 0) - (a.recent ?? 0))[0];
  const path = file?.kind === 'file' ? file.path : undefined;
  const value = diagnosticPaths ?? path ?? '';
  const paths = value
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  const check = useQuery({
    queryKey: [...workspaceKey(c), 'diagnostics', paths],
    enabled: false,
    retry: false,
    queryFn: () => callOperation(workspaceDiagnosticsOp, { id: c.id, paths }),
  });
  const diagnostics = check.data;
  return (
    <>
      <strong>{C.diagnostics}</strong>
      <span className="hint">{C.hint}</span>
      <textarea
        className="input"
        rows={2}
        value={value}
        placeholder={C.paths}
        aria-label={C.paths}
        onChange={(e) => updateWorkbench(c.id, { diagnosticPaths: e.target.value })}
      />
      <div className={s.row}>
        <Button
          size="sm"
          variant="primary"
          pending={check.isFetching}
          disabled={!paths.length}
          onClick={() => void check.refetch()}
        >
          {C.check}
        </Button>
        <Button
          size="sm"
          onClick={() => {
            updateWorkbench(c.id, { diagnosticPaths: undefined });
            openPanel(c.id, 'files');
          }}
        >
          {C.select}
        </Button>
      </div>
      {check.isError ? (
        <ErrorState error={check.error} />
      ) : (
        diagnostics && (
          <Reports key={JSON.stringify(diagnostics.reports.map((r) => r.path))} c={c} reports={diagnostics.reports} />
        )
      )}
    </>
  );
}
export function WorkspaceToolsPane({ conversation: c }: { conversation: DevelopmentConversation }) {
  const client = useQueryClient();
  const scroll = useTabScroll(c.id);
  const switchAgent = useUpdateConversation();
  const queryKey = [
    ...workspaceKey(c),
    'tools',
    c.agent?.role,
    c.modelPreference?.model,
    c.agent?.modelPreference?.model,
  ];
  const state = useQuery({ queryKey, queryFn: () => callOperation(workspaceToolsOp, { id: c.id }) });
  const change = useMutation({
    mutationFn: (params: z.infer<typeof workspaceMcpInputSchema> | HostSelection) =>
      'kind' in params ? callOperation(changeHostSelectionOp, params) : callOperation(changeWorkspaceMcpOp, params),
    onSuccess: (data) => {
      client.setQueryData(queryKey, data);
      for (const other of data.shared) void client.invalidateQueries({ queryKey: ['workspace', other.id] });
    },
  });
  if (state.isError) return <ErrorState error={state.error} onRetry={() => void state.refetch()} />;
  if (state.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const { shared, servers, languages, canEnable, directory } = state.data;
  const details = change.error instanceof ApiError ? change.error.details : undefined;
  const failedServer = typeof details?.name === 'string' ? details.name : change.variables?.name;
  const listFailed = details?.reason === 'list';
  const message = listFailed
    ? C.listFailed
    : details?.reason === 'conflict' &&
        typeof details.other === 'string' &&
        typeof details.tool === 'string' &&
        failedServer
      ? C.conflict(failedServer, details.other, details.tool)
      : undefined;
  return (
    <div className={panel.scroll} ref={scroll}>
      <div className={[s.content, s.integrations].join(' ')}>
        {state.data.failed.length > 0 && (
          <ErrorState
            error={state.data.failed.join(', ')}
            message={state.data.failed.map((key) => C.hostFailure[key]).join(' · ')}
            onRetry={() => void state.refetch()}
          />
        )}
        <div className={s.row}>
          <h3>{C.mcp}</h3>
          <span className="hint">{PERMISSIONS_COPY[c.permissionMode ?? PermissionMode.Ask].name}</span>
        </div>
        <span className="hint">{directory}</span>
        {servers.length ? (
          <>
            <span>{C.scope}</span>
            {shared.length > 0 && (
              <span className="hint">
                {C.others} · {shared.map((row) => row.title || C.unknown).join('、')}
              </span>
            )}
            {servers.some((server) => !server.dynamic) && <span className="hint">{C.inspectHelp}</span>}
            {!canEnable && (
              <div className={s.row}>
                <span>{C.readOnly}</span>
                {!c.delegationParentId && (
                  <Button
                    size="sm"
                    pending={switchAgent.isPending}
                    onClick={() => switchAgent.mutate({ id: c.id, agentId: DevelopmentRole.Build })}
                  >
                    {COMMAND_COPY.switchToBuild}
                  </Button>
                )}
              </div>
            )}
          </>
        ) : (
          !state.data.failed.includes('mcp') && <span className="hint">{C.noMcp}</span>
        )}
        {state.data.unavailableGrants?.map((name) => (
          <section className={s.block} key={name} aria-label={name}>
            <strong>{name}</strong>
            <span>{C.unlisted}</span>
            {change.isError && failedServer === name && <ErrorState error={change.error} />}
            <Button
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate({ id: c.id, name, action: 'disable' })}
            >
              {C.disable}
            </Button>
          </section>
        ))}
        {servers.map((server) => {
          const failed = change.isError && change.variables.id === c.id && failedServer === server.name;
          const dynamicChange = (enabled: boolean) => (
            <Button
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate({ id: c.id, kind: Kind.DynamicMcp, name: server.name, enabled })}
            >
              {enabled ? C.enable : C.disable}
            </Button>
          );
          const connected = server.status === ExternalMcpStatus.Connected;
          const action = (action: z.infer<typeof workspaceMcpInputSchema>['action']) => (
            <Button
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate({ id: c.id, name: server.name, action })}
            >
              {failed && action === 'inspect' ? C.recheck : C[action]}
            </Button>
          );
          return (
            <section
              className={s.block}
              key={server.name}
              aria-label={server.name}
              data-selected={server.enabled || undefined}
            >
              <div className={s.row}>
                <strong>{server.name}</strong>
                <span>{C[server.source]}</span>
              </div>
              <span>
                {ASSISTANT_SETTINGS_COPY.externalMcpStatus[server.status]} ·{' '}
                {server.enabled ? C.active : server.selected ? C.grantUnavailable : C.inaccessible}
              </span>
              {server.error && <span role="alert">{server.error}</span>}
              {server.needsReenable && (
                <span role="alert">{server.previousKind ? C.previousKind[server.previousKind] : C.needsReenable}</span>
              )}
              {server.dynamic && (
                <>
                  <span className="hint">{C.dynamicHint}</span>
                  <HostReason item={server} />
                </>
              )}
              {server.blocked?.map(({ tool, other, reason }) => (
                <span role="alert" key={tool}>
                  {C.pausedTool(tool)}{' '}
                  {reason === 'conflict' ? C.conflict(server.name, other, tool) : other + ' · ' + C.listFailed}
                </span>
              ))}
              {failed && <ErrorState error={change.error} message={message} />}
              <div className={s.row}>
                {server.hostControlled ? (
                  <span>{C.hostControlled}</span>
                ) : (
                  <>
                    {action(connected ? 'disconnect' : 'connect')}
                    {action('reconnect')}
                  </>
                )}
                {connected && !server.dynamic && !state.data.failed.includes('config') && action('inspect')}
              </div>
              {!(failed && listFailed) && server.tools?.length === 0 && <span>{C.noTools}</span>}
              {(failed && listFailed ? server.allowed : server.tools)?.map((name) => (
                <span key={name}>
                  {name} ·{' '}
                  {server.blocked?.some((b) => b.tool === opencodeToolName(server.name) + '_' + opencodeToolName(name))
                    ? C.toolUnavailable
                    : server.allowed?.includes(name)
                      ? C.active
                      : server.hasGrant && !server.enabled
                        ? C.toolUnavailable
                        : C.inaccessible}
                </span>
              ))}
              <div className={s.row}>
                {(server.hasGrant || server.previousKind === 'static') && action('disable')}
                {((server.dynamic && server.selected) || server.previousKind === Kind.DynamicMcp) &&
                  dynamicChange(false)}
                {!server.enabled && server.available && (server.dynamic ? dynamicChange(true) : action('enable'))}
              </div>
            </section>
          );
        })}
        <HostTools
          tools={state.data.hostTools}
          unavailable={state.data.failed.includes('tools')}
          pending={change.isPending}
          failed={failedServer}
          error={change.error}
          change={(name, enabled) => change.mutate({ id: c.id, kind: Kind.PluginTool, name, enabled })}
        />
        <h3>{C.lsp}</h3>
        {languages.map((service) => (
          <div key={service.id + service.root}>
            <strong>{service.id}</strong> · {C.languageStatus[service.status]}
            <div className="hint">
              {service.root} {service.extensions.join(' ')}
            </div>
          </div>
        ))}
        {(!languages.length || languages.every((l) => l.status === 'disabled' || !l.extensions.length)) && (
          <span>{C.configure}</span>
        )}
        <Diagnostics c={c} />
      </div>
    </div>
  );
}
