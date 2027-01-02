import {
  connectSshServerOp,
  ErrorCode,
  MasterPasswordState,
  SshAuthKind,
  type SshCapabilities,
  type SshConfig,
  type SshHostKey,
  type SshServerDTO,
  saveSshServerOp,
  sshConfigSchema,
  sshHostKeySchema,
  testSshServerOp,
} from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useRef, useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { CredentialsCheck } from '../onboarding/credentials-check.tsx';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import s from './servers.module.css';
import { serversQuery } from './servers.queries.ts';

type Intent = 'save' | 'test' | 'connect' | 'select';
const blank: SshConfig = {
  name: '',
  environment: '',
  host: '',
  port: 22,
  username: '',
  authKind: SshAuthKind.Password,
  keyPath: '',
  initialDirectory: '',
  projectIds: [],
  notes: '',
  jumpServerId: null,
};
function challenge(error: unknown, intent: Intent) {
  if (!(error instanceof ApiError) || error.code !== ErrorCode.SshHostUnverified) return;
  const key = sshHostKeySchema.safeParse(error.details);
  const previous = error.details?.previous;
  if (key.success) return { key: key.data, intent, previous: typeof previous === 'string' ? previous : undefined };
}

type ConnectionProps = {
  server?: SshServerDTO | undefined;
  loginOnly?: boolean;
  connectLabel?: string | undefined;
  failure?: unknown;
  select?: ((server: SshServerDTO) => void) | undefined;
  close: () => void;
  done: (item: SshServerDTO) => void;
};
export function ConnectionDialog({
  server,
  loginOnly = false,
  connectLabel,
  failure,
  close,
  done,
  select,
}: ConnectionProps) {
  const client = useQueryClient();
  const servers = useQuery(serversQuery);
  const projects = useQuery({ ...projectsQuery, enabled: !loginOnly });
  const [config, setConfig] = useState<SshConfig>(() => (server ? sshConfigSchema.parse(server) : blank));
  const [secret, setSecret] = useState('');
  const [remember, setRemember] = useState(server?.hasCredential ?? false);
  const [saved, setSaved] = useState(server);
  const [intent, busy] = useState<Intent>();
  const [verify, ask] = useState(() => challenge(failure, select ? 'select' : 'connect'));
  const [trusted, trust] = useState<SshHostKey>();
  const [error, fail] = useState(failure);
  const [tested, report] = useState<SshCapabilities>();
  const keyFile = useRef<HTMLInputElement>(null);
  const stored =
    !!saved?.hasCredential &&
    saved.host === config.host &&
    saved.port === config.port &&
    saved.username === config.username &&
    saved.authKind === config.authKind &&
    saved.keyPath === config.keyPath &&
    (saved.jumpServerId ?? null) === (config.jumpServerId ?? null);
  const agent = config.authKind === SshAuthKind.Agent;
  const environment = useQuery({ ...environmentQuery, enabled: !agent && (remember || stored) });
  const vault = environment.data?.credentials;
  const locked =
    vault &&
    (vault.masterPassword === MasterPasswordState.Locked ||
      (!vault.system && vault.masterPassword === MasterPasswordState.None));
  const valid = sshConfigSchema.safeParse(config).success;
  const canLogin =
    valid &&
    (agent
      ? servers.data?.agentAvailable
      : config.authKind !== SshAuthKind.Password || secret || (stored && (loginOnly || remember)));
  function reset() {
    fail(undefined);
    report(undefined);
  }
  function update(fields: Partial<SshConfig>) {
    reset();
    trust(undefined);
    if (fields.authKind) {
      setSecret('');
      setRemember(false);
      fields.keyPath = '';
    }
    setConfig({ ...config, ...fields });
  }
  async function submit(next: Intent, trustedHost = trusted) {
    reset();
    busy(next);
    try {
      const value = agent ? undefined : secret || undefined;
      let item = saved;
      if (next === 'test') {
        const result = await callOperation(testSshServerOp, { id: item?.id, config, secret: value, trustedHost });
        report(result);
        trust(result.hostKey);
        return;
      }
      if (!loginOnly) {
        item = await callOperation(saveSshServerOp, {
          id: item?.id,
          config,
          secret: next === 'save' && remember ? value : undefined,
          forgetSaved: stored && !remember,
        });
        setSaved(item);
      }
      if (!item) return;
      if (next === 'connect' || next === 'select')
        item = await callOperation(connectSshServerOp, {
          id: item.id,
          secret: value,
          remember,
          trustedHost,
          expectedUpdatedAt: item.updatedAt,
        });
      await client.invalidateQueries({ queryKey: serversQuery.queryKey });
      if (next === 'select') select?.(item);
      else done(item);
    } catch (e) {
      ask(challenge(e, next));
      fail(e);
    } finally {
      busy(undefined);
    }
  }
  if (verify)
    return (
      <Dialog
        open
        title={verify.previous ? C.changed : C.verify}
        onOpenChange={(v) => {
          if (!v) {
            ask(undefined);
            reset();
          }
        }}
        footer={
          <>
            <Button
              onClick={() => {
                ask(undefined);
                reset();
              }}
            >
              {COMMON_COPY.cancel}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                ask(undefined);
                trust(verify.key);
                void submit(verify.intent, verify.key);
              }}
            >
              {verify.previous ? C.verified : verify.intent === 'test' ? C.trustTest : C.trust}
            </Button>
          </>
        }
      >
        <div className="col">
          <strong className="mono">{C.where(config)}</strong>
          {verify.previous ? (
            <>
              <p className={s.warning}>{C.caution}</p>
              <div>
                {C.previous}
                <code className={s.key}>{verify.previous}</code>
              </div>
              <div>
                {C.currentKey} · {verify.key.algorithm}
                <code className={s.key}>{verify.key.fingerprint}</code>
              </div>
            </>
          ) : (
            <>
              <p>{verify.intent === 'test' ? C.firstTest : C.firstTrust}</p>
              <details>
                <summary>{C.fingerprint}</summary>
                <code className={s.key}>
                  {verify.key.algorithm} · {verify.key.fingerprint}
                </code>
              </details>
            </>
          )}
        </div>
      </Dialog>
    );
  function input(
    k: 'name' | 'environment' | 'host' | 'username' | 'initialDirectory' | 'keyPath' | 'notes',
    placeholder?: string,
  ) {
    return (
      <label className="field">
        <span className="label">{C[k]}</span>
        <input
          className="input"
          value={config[k]}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(e) => update({ [k]: e.target.value })}
        />
      </label>
    );
  }
  return (
    <Dialog
      open
      title={!server ? C.add : loginOnly ? C.login(server.name) : C.editing(server.name)}
      onOpenChange={(v) => {
        if (!v && !intent) close();
      }}
      footer={
        <div className={s.actions}>
          <Button size="sm" disabled={!!intent} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          {!loginOnly && (
            <>
              <Button
                size="sm"
                pending={intent === 'test'}
                disabled={!!intent || !canLogin}
                onClick={() => void submit('test')}
              >
                {C.test}
              </Button>
              <Button
                size="sm"
                pending={intent === 'save'}
                variant={server?.connectionId ? 'primary' : 'secondary'}
                disabled={!!intent || !valid}
                onClick={() => void submit('save')}
              >
                {C.saveOnly}
              </Button>
            </>
          )}
          {select && (
            <Button
              size="sm"
              pending={intent === 'select'}
              variant="primary"
              disabled={!!intent || !canLogin}
              onClick={() => void submit('select')}
            >
              {C.select}
            </Button>
          )}
          {!server?.connectionId && (
            <Button
              size="sm"
              pending={intent === 'connect'}
              variant={select ? 'secondary' : 'primary'}
              disabled={!!intent || !canLogin}
              onClick={() => void submit('connect')}
            >
              {connectLabel ?? C.connect}
            </Button>
          )}
        </div>
      }
    >
      <fieldset className={s.form} disabled={!!intent}>
        {loginOnly ? (
          <strong className="mono">{C.account(config)}</strong>
        ) : (
          <>
            <div className={s.pair}>
              {input('name')}
              {input('environment')}
            </div>
            <div className={s.pair}>
              {input('host')}
              <label className="field">
                <span className="label">{C.port}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  className="input"
                  value={config.port || ''}
                  onChange={(e) => update({ port: Number(e.target.value) })}
                />
              </label>
            </div>
            <div className={s.pair}>
              {input('username')}
              <label className="field">
                <span className="label">{C.auth}</span>
                <select
                  className="select"
                  value={config.authKind}
                  onChange={(e) => update({ authKind: sshConfigSchema.shape.authKind.parse(e.target.value) })}
                >
                  {Object.values(SshAuthKind).map((a) => (
                    <option key={a} value={a}>
                      {C.methods[a]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {config.authKind === SshAuthKind.PrivateKey && (
              <div className={s.keyRow}>
                {input('keyPath')}
                {window.aw && (
                  <>
                    <input
                      type="file"
                      ref={keyFile}
                      hidden
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) update({ keyPath: window.aw?.getPathForFile(file) ?? '' });
                        e.target.value = '';
                      }}
                    />
                    <Button size="sm" onClick={() => keyFile.current?.click()}>
                      {C.pickKey}
                    </Button>
                  </>
                )}
              </div>
            )}
          </>
        )}
        {agent ? (
          <div className="row">
            <small>{servers.data?.agentAvailable ? C.available : C.missing}</small>
            <Button size="sm" pending={servers.isFetching} onClick={() => void servers.refetch()}>
              {C.refresh}
            </Button>
          </div>
        ) : (
          <>
            <label className="field">
              <span className="label">{config.authKind === SshAuthKind.Password ? C.secret : C.passphrase}</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder={stored ? C.kept : undefined}
                value={secret}
                onChange={(e) => {
                  reset();
                  setSecret(e.target.value);
                }}
              />
            </label>
            {(!loginOnly || !stored || secret) && (
              <label className={s.check}>
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                {C.remember}
              </label>
            )}
            {stored && !remember && !loginOnly && <small className={s.warning}>{C.forget}</small>}
          </>
        )}
        {!loginOnly && (
          <>
            <label className="field">
              <span className="label">{C.jumpServer}</span>
              <select
                className="select"
                value={config.jumpServerId ?? ''}
                onChange={(e) => update({ jumpServerId: e.target.value || null })}
              >
                <option value="">{C.noJumpServer}</option>
                {(servers.data?.items ?? [])
                  .filter((candidate) => {
                    if (!server) return true;
                    if (candidate.id === server.id) return false;
                    // Hide candidates whose own jump chain leads back to the server being edited.
                    const seen = new Set<string>([server.id]);
                    let cursor: string | null = candidate.jumpServerId;
                    while (cursor) {
                      if (seen.has(cursor)) return false;
                      seen.add(cursor);
                      cursor = servers.data?.items.find((s) => s.id === cursor)?.jumpServerId ?? null;
                    }
                    return true;
                  })
                  .map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {[candidate.environment, candidate.name].filter(Boolean).join(' · ')} ({C.account(candidate)})
                    </option>
                  ))}
              </select>
            </label>
            {input('initialDirectory', C.directoryHint)}
            {!!projects.data?.length && (
              <fieldset className={s.projects}>
                <legend className="label">{C.projects}</legend>
                {projects.data.map((p) => (
                  <label key={p.id} className={s.check}>
                    <input
                      type="checkbox"
                      checked={config.projectIds.includes(p.id)}
                      onChange={(e) =>
                        update({
                          projectIds: e.target.checked
                            ? [...config.projectIds, p.id]
                            : config.projectIds.filter((id) => id !== p.id),
                        })
                      }
                    />
                    {p.name}
                  </label>
                ))}
              </fieldset>
            )}
            {projects.error && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
            {input('notes', C.notesHint)}
            {server?.connectionId && <small>{C.changeNotice}</small>}
          </>
        )}
      </fieldset>
      {!agent && (remember || stored) && locked && environment.data && (
        <CredentialsCheck environment={environment.data} />
      )}
      {tested && (
        <div className={s.report} role="status">
          <strong>{C.success}</strong>
          <div>
            {C.shell(tested.shell)} · {C.sftp(tested.sftp)}
          </div>
        </div>
      )}
      {error != null && <ErrorState error={error} />}
    </Dialog>
  );
}

/** 复用已有身份。未保存密码、首次验证主机或登录失败时才要求补充。 */

export function useServerLogin(done: (item: SshServerDTO) => void, privateOnly?: () => void, connectLabel?: string) {
  const [login, show] = useState<{ server: SshServerDTO; failure?: unknown }>();
  const [pending, busy] = useState(false);
  function finish(server: SshServerDTO) {
    show(undefined);
    done(server);
  }
  async function connect(server: SshServerDTO, promptForLogin = false) {
    if (server.connectionId) return finish(server);
    if (promptForLogin || (server.authKind === SshAuthKind.Password && !server.hasCredential)) return show({ server });
    busy(true);
    try {
      finish(await callOperation(connectSshServerOp, { id: server.id, expectedUpdatedAt: server.updatedAt }));
    } catch (failure) {
      show({ server, failure });
    } finally {
      busy(false);
    }
  }
  return {
    connect,
    pending,
    dialog: login && (
      <ConnectionDialog
        server={login.server}
        failure={login.failure}
        connectLabel={connectLabel}
        select={privateOnly ? finish : undefined}
        loginOnly
        close={() => show(undefined)}
        done={(item) => {
          show(undefined);
          if (privateOnly) privateOnly();
          else done(item);
        }}
      />
    ),
  };
}

export function ConnectServer({
  server,
  done,
  children,
}: {
  server: SshServerDTO;
  done: (item: SshServerDTO) => void;
  children?: ReactNode;
}) {
  const { connect, pending, dialog } = useServerLogin(done);
  return (
    <>
      <Button size="sm" variant="primary" pending={pending} onClick={() => void connect(server)}>
        {children ?? (server.disconnectReason ? C.reconnect : C.connect)}
      </Button>
      {dialog}
    </>
  );
}
