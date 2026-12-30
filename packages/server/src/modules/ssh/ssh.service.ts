import { randomUUID } from 'node:crypto';
import {
  AppError,
  type ConnectSshServer,
  CredentialKind,
  ErrorCode,
  type SaveSshServer,
  ServerEventType,
  SshAuthKind,
  type SshConfig,
  SshDisconnect,
  type SshHostKey,
  type SshServerDTO,
  type TestSshServer,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { host } from '../../core/platform.ts';
import type { CredentialsService } from '../credentials/index.ts';
import { agentAvailable, checkSftp, disconnected, login, openPty, type SshConnection } from './ssh.client.ts';
import { sshConversations } from './ssh.conversations.ts';
import { personalFiles, type SshFileAccess } from './ssh.files.ts';
import { matchesHost } from './ssh.host.ts';
import { type StoredServer, sshRepo } from './ssh.repo.ts';
import { createSshTerminals } from './ssh.terminals.ts';

export type SshDeps = {
  files: () => SshFileAccess;
  db: Db;
  clock: Clock;
  credentials: CredentialsService;
  unit: UnitOfWork;
  env: NodeJS.ProcessEnv;
};
function sameIdentity(a: StoredServer, b: Omit<SshConfig, 'projectIds'>) {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.username === b.username &&
    a.authKind === b.authKind &&
    a.keyPath === b.keyPath
  );
}
export function createSshService({ db, clock, credentials, unit, env, files }: SshDeps) {
  const repo = sshRepo(db);
  const connections = new Map<string, SshConnection>();
  // 用户取消、修改身份或退出时，让尚未完成的认证失效。
  const connecting = new Map<string, string>();
  const disconnectedBy = new Map<string, SshDisconnect>();
  const socket = () => host.sshAgentSocket(env);
  const changed = (serverId: string) => unit.publish({ type: ServerEventType.SshUpdated, data: { serverId } });
  function connection(id: string) {
    const current = connections.get(id);
    if (!current) throw disconnected();
    return current;
  }
  const terminals = createSshTerminals(connection, (id) => repo.get(id).initialDirectory, changed);

  const conversations = sshConversations(
    { clock, unit },
    {
      files,
      hasServers: repo.hasServers,
      saved: repo.list,
      connected: (id) => connections.has(id),
      describe: (id) => describe(repo.get(id)),
      connection,
      changed,
      reconnect: (id) => connect({ id }),
    },
  );
  const personal = personalFiles({ clock, unit }, (id) => describe(repo.get(id)), connection, conversations.current);
  function disconnect(id: string, reason: SshDisconnect = SshDisconnect.User) {
    const current = connections.get(id);
    connecting.delete(id);
    disconnectedBy.set(id, reason);
    if (reason === SshDisconnect.Changed) {
      conversations.forget(id);
      personal.forget(id);
    }
    if (current) {
      connections.delete(id);
      current.active = false;
      terminals.disconnect(id);
      current.client.end();
    }
    changed(id);
  }
  function describe({ credentialId, ...record }: StoredServer): SshServerDTO {
    const { id } = record;
    const connected = connections.get(id);
    return {
      ...record,
      projectIds: repo.projects(id),
      hasCredential: !!credentialId,
      connectionId: connected?.id ?? null,
      sftp: connected?.sftp ?? null,
      safeReplace: connected?.safeReplace ?? null,
      disconnectReason: disconnectedBy.get(id) ?? null,
      conversations: conversations.count(id),
      transfers: personal.count(id) + conversations.transfers(id),
    };
  }
  function replaceCredential(
    previous: string | null,
    prepared: Awaited<ReturnType<CredentialsService['prepare']>> | undefined,
    keep: boolean,
    save: (credential: string | null) => void,
  ) {
    unit.transact(() => {
      prepared?.save(db);
      const next = prepared?.id ?? (keep ? previous : null);
      save(next);
      if (previous && next !== previous) credentials.remove(previous, db);
    });
  }
  async function save({ id: existing, config, secret, forgetSaved }: SaveSshServer) {
    const id = existing ?? randomUUID();
    const values = { ...config, keyPath: config.authKind === SshAuthKind.PrivateKey ? config.keyPath : '' };
    const prepared =
      secret && config.authKind !== SshAuthKind.Agent
        ? await credentials.prepare(CredentialKind.SshSecret, secret)
        : undefined;
    const previous = existing ? repo.get(existing) : undefined;
    const same = previous && sameIdentity(previous, values);
    const now = clock.now();
    replaceCredential(previous?.credentialId ?? null, prepared, !!same && !forgetSaved, (credentialId) =>
      repo.save(values, id, previous?.createdAt ?? now, now, credentialId, same ? previous.hostKey : null),
    );
    if (previous && (!same || prepared || forgetSaved)) disconnect(id, SshDisconnect.Changed);
    else changed(id);
    return describe(repo.get(id));
  }
  async function authenticate(
    config: SshConfig,
    previous: StoredServer | undefined,
    secret?: string,
    trustedHost?: SshHostKey,
  ) {
    const stored = previous && sameIdentity(previous, config) ? previous : undefined;
    const value = secret ?? (stored?.credentialId ? await credentials.reveal(stored.credentialId) : undefined);
    return login(config, value, socket(), trustedHost ?? stored?.hostKey ?? null, host.homeDir(env));
  }
  async function test({ config, id, secret, trustedHost }: TestSshServer) {
    const previous = id ? repo.get(id) : undefined;
    const { client, hostKey } = await authenticate(config, previous, secret, trustedHost);
    try {
      const shell = await openPty(client, '').then(
        (channel) => {
          channel.close();
          return true;
        },
        () => false,
      );
      return { shell, sftp: (await checkSftp(client)).sftp, hostKey };
    } finally {
      client.end();
    }
  }

  async function connect({ id, secret, trustedHost, remember, expectedUpdatedAt }: ConnectSshServer) {
    const previous = repo.get(id);
    if (expectedUpdatedAt !== undefined && previous.updatedAt !== expectedUpdatedAt)
      throw new AppError(ErrorCode.SshTargetChanged, 'SSH profile changed while the login dialog was open');
    if (connections.has(id)) return describe(previous);
    const attempt = randomUUID();
    connecting.set(id, attempt);
    try {
      return await establish(previous, attempt, secret, trustedHost, remember);
    } catch (error) {
      if (
        connecting.get(id) === attempt &&
        previous.hostKey &&
        error instanceof AppError &&
        (error.code === ErrorCode.SshHostUnverified || error.code === ErrorCode.SshHostRevoked)
      )
        disconnect(id, SshDisconnect.Changed);
      throw error;
    } finally {
      if (connecting.get(id) === attempt) connecting.delete(id);
    }
  }

  async function establish(
    previous: StoredServer,
    attempt: string,
    secret?: string,
    trustedHost?: SshHostKey,
    remember?: boolean,
  ) {
    const { id } = previous;
    const config = { ...previous, projectIds: repo.projects(id) };
    const { client, hostKey } = await authenticate(config, previous, secret, trustedHost);
    const current: SshConnection = { client, id: attempt, active: true, sftp: false, safeReplace: null };
    client.once('close', () => {
      current.active = false;
      if (connections.get(id) === current) disconnect(id, SshDisconnect.Lost);
    });
    try {
      Object.assign(current, await checkSftp(client));
      const prepared =
        remember && secret && previous.authKind !== SshAuthKind.Agent
          ? await credentials.prepare(CredentialKind.SshSecret, secret)
          : undefined;
      if (connecting.get(id) !== attempt) throw disconnected();
      const latest = repo.get(id);
      if (
        !current.active ||
        !sameIdentity(latest, previous) ||
        latest.credentialId !== previous.credentialId ||
        connections.has(id)
      )
        throw disconnected();
      replaceCredential(previous.credentialId, prepared, true, (credentialId) =>
        repo.verify(id, hostKey, credentialId),
      );
      if (previous.hostKey && !matchesHost(previous.hostKey, hostKey)) disconnect(id, SshDisconnect.Changed);
      connections.set(id, current);
      disconnectedBy.delete(id);
      changed(id);
      return describe(repo.get(id));
    } catch (error) {
      client.end();
      throw error;
    }
  }

  return {
    async list() {
      return { items: repo.list().map(describe), agentAvailable: await agentAvailable(socket()) };
    },
    save,
    test,
    connect,
    disconnect: (id: string) => {
      repo.get(id);
      disconnect(id);
    },
    terminals,
    personal,
    conversations,
    remove(id: string) {
      const server = repo.get(id);
      unit.transact(() => {
        repo.remove(id);
        if (server.credentialId) credentials.remove(server.credentialId, db);
      });
      conversations.forget(id);
      personal.forget(id);
      disconnect(id);
      disconnectedBy.delete(id);
    },
    dispose() {
      connecting.clear();
      personal.dispose();
      conversations.dispose();
      for (const id of connections.keys()) disconnect(id);
    },
  };
}
export type SshService = ReturnType<typeof createSshService>;
