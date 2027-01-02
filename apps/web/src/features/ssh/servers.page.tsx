import { disconnectSshServerOp, removeSshServerOp, type SshServerDTO } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTE_IDS } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { PersonalTools } from './command-panel.tsx';
import { ConnectionDialog, ConnectServer } from './connection-dialog.tsx';
import { ServerIdentity } from './identity.tsx';
import { ImportSshConfigDialog } from './import-config-dialog.tsx';
import { AttachSnippet } from './personal-terminal.tsx';
import s from './servers.module.css';
import { serversQuery } from './servers.queries.ts';

const route = getRouteApi(ROUTE_IDS.servers);

function Usage({ server }: { server: SshServerDTO }) {
  return (
    <span className={s.usage}>
      <span>{C.sessions(server.conversations)}</span> · <span>{C.transfers(server.transfers)}</span>
    </span>
  );
}
function ServerDetails({
  item,
  allServers,
  edit,
  removed,
}: {
  item: SshServerDTO;
  allServers: readonly SshServerDTO[];
  edit: () => void;
  removed: () => void;
}) {
  const client = useQueryClient();
  const [attach, choose] = useState(false);
  const projects = useQuery(projectsQuery);
  const [confirm, request] = useState<'remove' | 'disconnect'>();
  const remove = confirm === 'remove';
  const action = useMutation({
    mutationFn: () => callOperation(remove ? removeSshServerOp : disconnectSshServerOp, { id: item.id }),
    onSuccess: async () => {
      request(undefined);
      await client.invalidateQueries({ queryKey: serversQuery.queryKey });
      if (remove) removed();
    },
  });
  const names = projects.data?.filter((p) => item.projectIds.includes(p.id)).map((p) => p.name);
  const jumpHost = item.jumpServerId ? allServers.find((s) => s.id === item.jumpServerId) : undefined;
  return (
    <div className={s.detail}>
      <div className={s.summary}>
        <div className={s.actions}>
          <ServerIdentity server={item} />
          <div className={s.line}>
            {item.connectionId && (
              <Button size="sm" variant="primary" icon="message" onClick={() => choose(true)}>
                {C.attachToChat}
              </Button>
            )}
            <Button size="sm" variant="ghost" icon="edit" onClick={edit}>
              {C.edit}
            </Button>
            {item.connectionId ? (
              <Button size="sm" onClick={() => request('disconnect')}>
                {C.disconnect}
              </Button>
            ) : (
              <ConnectServer
                server={item}
                done={() => void client.invalidateQueries({ queryKey: serversQuery.queryKey })}
              />
            )}
            <Button
              variant="ghost"
              size="sm"
              icon="trash"
              aria-label={C.remove}
              title={C.remove}
              onClick={() => request('remove')}
            />
          </div>
        </div>
        <details key={item.connectionId ?? 'offline'} open={!item.connectionId}>
          <summary>
            {C.details}
            {item.sftp !== null && <span className={item.sftp ? 'sub' : s.warning}> · {C.sftp(item.sftp)}</span>}
          </summary>
          <dl className={s.info}>
            <dt>{C.auth}</dt>
            <dd>{C.methods[item.authKind]}</dd>
            {item.keyPath && (
              <>
                <dt>{C.keyPath}</dt>
                <dd className="mono">{item.keyPath}</dd>
              </>
            )}
            {jumpHost && (
              <>
                <dt>{C.jumpServer}</dt>
                <dd>
                  {jumpHost.name} · <span className="mono">{C.account(jumpHost)}</span>
                </dd>
              </>
            )}
            <dt>{C.initialDirectory}</dt>
            <dd>{item.initialDirectory || C.directoryHint}</dd>
            <dt>{C.projects}</dt>
            <dd>{names?.join('、') || C.noProject}</dd>
            {item.notes && (
              <>
                <dt>{C.notes}</dt>
                <dd>{item.notes}</dd>
              </>
            )}
            {item.hostKey && (
              <>
                <dt>{C.savedKey}</dt>
                <dd className="mono">
                  {item.hostKey.algorithm} · {item.hostKey.fingerprint}
                </dd>
              </>
            )}
          </dl>
        </details>
      </div>
      {item.connectionId && (
        <div className={s.work}>
          <PersonalTools key={item.connectionId} server={item} />
        </div>
      )}
      {attach && item.connectionId && <AttachSnippet server={item} close={() => choose(false)} />}
      {confirm && (
        <Dialog
          open
          title={C.confirm(item.name, remove)}
          onOpenChange={(v) => {
            if (!v && !action.isPending) {
              request(undefined);
              action.reset();
            }
          }}
          footer={
            <>
              <Button
                disabled={action.isPending}
                onClick={() => {
                  request(undefined);
                  action.reset();
                }}
              >
                {COMMON_COPY.cancel}
              </Button>
              <Button variant="danger" pending={action.isPending} onClick={() => action.mutate()}>
                {remove ? C.remove : C.disconnect}
              </Button>
            </>
          }
        >
          <Usage server={item} />
          {item.connectionId && <p>{C.lost}</p>}
          {remove && <p>{C.deleteNote}</p>}
          {action.error && <ErrorState error={action.error} />}
        </Dialog>
      )}
    </div>
  );
}

export function ServersPage() {
  const { serverId } = route.useSearch();
  const navigate = route.useNavigate();
  const servers = useQuery(serversQuery);
  const projects = useQuery(projectsQuery);
  const [edit, open] = useState<SshServerDTO | 'new'>();
  const [importing, setImporting] = useState(false);
  const [project, choose] = useState('');
  const [env, filter] = useState('');
  const [state, show] = useState('');
  const items = servers.data?.items ?? [];
  const environments = [...new Set(items.map((i) => i.environment).filter(Boolean))];
  const visible = items.filter(
    (i) =>
      (!project || i.projectIds.includes(project)) &&
      (!env || i.environment === env) &&
      (!state || !!i.connectionId === (state === 'live')),
  );
  const current = visible.find((i) => i.id === serverId) ?? visible[0];
  const select = (id?: string) => void navigate({ search: (prev) => ({ ...prev, serverId: id }), replace: true });
  const reset = () => {
    choose('');
    filter('');
    show('');
  };
  return (
    <div className={s.page}>
      <div className={s.actions}>
        <div className={s.line}>
          <select className="select" aria-label={C.projects} value={project} onChange={(e) => choose(e.target.value)}>
            <option value="">{C.allProjects}</option>
            {projects.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select className="select" aria-label={C.environment} value={env} onChange={(e) => filter(e.target.value)}>
            <option value="">{C.allEnvs}</option>
            {environments.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <select className="select" aria-label={C.status} value={state} onChange={(e) => show(e.target.value)}>
            <option value="">{C.reset}</option>
            <option value="live">{C.connected}</option>
            <option value="idle">{C.offline}</option>
          </select>
        </div>
        <div className={s.line}>
          <Button onClick={() => setImporting(true)}>{C.importConfig}</Button>
          <Button variant="primary" icon="plus" onClick={() => open('new')}>
            {C.add}
          </Button>
        </div>
      </div>
      {servers.error && <ErrorState error={servers.error} onRetry={() => void servers.refetch()} />}
      {projects.error && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
      {servers.isPending && <span role="status">{COMMON_COPY.loading}</span>}
      {servers.data &&
        (current ? (
          <div className={s.split}>
            <div className={s.list}>
              {visible.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={s.host}
                  aria-pressed={current.id === item.id}
                  onClick={() => select(item.id)}
                >
                  <ServerIdentity server={item} />
                  <Usage server={item} />
                </button>
              ))}
            </div>
            <ServerDetails
              key={current.id}
              item={current}
              allServers={items}
              edit={() => open(current)}
              removed={() => select()}
            />
          </div>
        ) : (
          <div className={s.empty}>
            <Icon name="server" />
            <strong>{items.length ? C.noMatches : C.empty}</strong>
            {items.length ? <Button onClick={reset}>{C.clear}</Button> : <p>{C.intro}</p>}
          </div>
        ))}
      {importing && (
        <ImportSshConfigDialog
          close={() => setImporting(false)}
          imported={(added) => {
            setImporting(false);
            reset();
            if (added[0]) select(added[0].id);
          }}
        />
      )}
      {edit && (
        <ConnectionDialog
          server={edit === 'new' ? undefined : edit}
          close={() => open(undefined)}
          done={(server) => {
            open(undefined);
            reset();
            select(server.id);
          }}
        />
      )}
    </div>
  );
}
