import { randomUUID } from 'node:crypto';
import {
  AppError,
  type ConnectSshServer,
  CredentialKind,
  ErrorCode,
  type ImportSshConfig,
  type SaveSshServer,
  ServerEventType,
  SSH_JUMP_MAX_HOPS,
  SshAuthKind,
  type SshConfig,
  SshDisconnect,
  type SshHostKey,
  type SshServerDTO,
  type TestSshServer,
} from '@aw/shared';
import type { Client } from 'ssh2';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { host } from '../../core/platform.ts';
import type { CredentialsService } from '../credentials/index.ts';
import {
  agentAvailable,
  checkSftp,
  disconnected,
  forwardTunnel,
  login,
  openPty,
  type SshConnection,
} from './ssh.client.ts';
import { sshConversations } from './ssh.conversations.ts';
import { personalFiles, type SshFileAccess } from './ssh.files.ts';
import { matchesHost } from './ssh.host.ts';
import { discoverOpenSshConfig } from './ssh.openssh-config.ts';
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
    a.keyPath === b.keyPath &&
    (a.jumpServerId ?? null) === (b.jumpServerId ?? null)
  );
}
const closeClients = (clients: readonly Client[]) => {
  for (const client of clients) client.end();
};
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
      if (current.jumpClients) closeClients(current.jumpClients);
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
  function resolveJumpChain(jumpServerId: string | null | undefined, selfId?: string): StoredServer[] {
    if (!jumpServerId) return [];
    const byId = new Map(repo.list().map((s) => [s.id, s]));
    const visited = new Set<string>(selfId ? [selfId] : []);
    const reversed: StoredServer[] = [];
    let currentId: string | null = jumpServerId;
    while (currentId) {
      if (visited.has(currentId)) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'SSH jump server configuration contains a cycle', {
          jumpServerId: currentId,
        });
      }
      const hop = byId.get(currentId);
      if (!hop) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'Referenced SSH jump server was not found', {
          jumpServerId: currentId,
        });
      }
      visited.add(currentId);
      reversed.push(hop);
      if (reversed.length > SSH_JUMP_MAX_HOPS) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'SSH jump chain exceeds maximum hops', {
          maxHops: SSH_JUMP_MAX_HOPS,
        });
      }
      currentId = hop.jumpServerId;
    }
    return reversed.reverse();
  }

  async function save({ id: existing, config, secret, forgetSaved }: SaveSshServer) {
    const id = existing ?? randomUUID();
    resolveJumpChain(config.jumpServerId, existing);
    const values = {
      ...config,
      jumpServerId: config.jumpServerId ?? null,
      keyPath: config.authKind === SshAuthKind.PrivateKey ? config.keyPath : '',
    };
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
    const hops = resolveJumpChain(config.jumpServerId, previous?.id);
    const stored = previous && sameIdentity(previous, config) ? previous : undefined;
    const value = secret ?? (stored?.credentialId ? await credentials.reveal(stored.credentialId) : undefined);
    const agentSocket = socket();
    const home = host.homeDir(env);
    const jumpClients: Client[] = [];
    try {
      let stream: Awaited<ReturnType<typeof forwardTunnel>> | undefined;
      for (const hop of hops) {
        const hopSecret = hop.credentialId ? await credentials.reveal(hop.credentialId) : undefined;
        try {
          const hopLogin = await login({ ...hop, projectIds: [] }, hopSecret, agentSocket, hop.hostKey, home, stream);
          jumpClients.push(hopLogin.client);
          stream = undefined;
        } catch (error) {
          if (
            error instanceof AppError &&
            (error.code === ErrorCode.SshHostUnverified || error.code === ErrorCode.SshAuthenticationFailed)
          ) {
            throw new AppError(ErrorCode.SshJumpInvalid, 'Jump server requires verification or saved credentials', {
              jumpServerId: hop.id,
              jumpName: hop.name,
              cause: error.code,
            });
          }
          throw error;
        }
        const nextHop = hops[jumpClients.length];
        const nextHost = nextHop ? nextHop.host : config.host;
        const nextPort = nextHop ? nextHop.port : config.port;
        const lastClient = jumpClients.at(-1);
        if (lastClient) stream = await forwardTunnel(lastClient, nextHost, nextPort);
      }
      const target = await login(config, value, agentSocket, trustedHost ?? stored?.hostKey ?? null, home, stream);
      return { ...target, jumpClients };
    } catch (error) {
      closeClients(jumpClients);
      throw error;
    }
  }
  async function test({ config, id, secret, trustedHost }: TestSshServer) {
    const previous = id ? repo.get(id) : undefined;
    const { client, hostKey, jumpClients } = await authenticate(config, previous, secret, trustedHost);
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
      closeClients(jumpClients);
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
    const { client, hostKey, jumpClients } = await authenticate(config, previous, secret, trustedHost);
    const current: SshConnection = { client, id: attempt, active: true, sftp: false, safeReplace: null, jumpClients };
    const onLost = () => {
      current.active = false;
      if (connections.get(id) === current) disconnect(id, SshDisconnect.Lost);
    };
    client.once('close', onLost);
    for (const jump of jumpClients) jump.once('close', onLost);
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
      closeClients(jumpClients);
      throw error;
    }
  }

  async function discoverConfig() {
    const existing = repo.list();
    const savedKeys = new Set(existing.map((s) => `${s.username}@${s.host}:${s.port}`));
    const savedNames = new Set(existing.map((s) => s.name));
    return discoverOpenSshConfig(host.homeDir(env), env, savedKeys, await agentAvailable(socket()), savedNames);
  }

  async function importConfig({ aliases, environment, projectIds }: ImportSshConfig) {
    const discovery = await discoverConfig();
    const byAlias = new Map(discovery.items.map((item) => [item.alias, item]));
    const selected = new Set(aliases);
    for (const alias of aliases) {
      const candidate = byAlias.get(alias);
      if (!candidate) {
        throw new AppError(ErrorCode.ValidationFailed, 'SSH config alias not found', { alias });
      }
      if (candidate.unsupportedReason) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'SSH config alias uses unsupported proxy configuration', {
          alias,
          reason: candidate.unsupportedReason,
        });
      }
    }
    const existing = repo.list();
    const existingByKey = new Map(existing.map((s) => [`${s.username}@${s.host}:${s.port}`, s.id]));
    const existingByName = new Map(existing.map((s) => [s.name, s.id]));
    const createdIds = new Map<string, string>();
    const ordered: string[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (alias: string) => {
      if (visited.has(alias)) return;
      if (visiting.has(alias)) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'SSH config ProxyJump cycle detected', { alias });
      }
      visiting.add(alias);
      const item = byAlias.get(alias);
      if (item?.proxyJump && selected.has(item.proxyJump)) visit(item.proxyJump);
      visiting.delete(alias);
      visited.add(alias);
      ordered.push(alias);
    };
    for (const alias of selected) visit(alias);

    const savedIds: string[] = [];
    const now = clock.now();
    unit.transact(() => {
      for (const alias of ordered) {
        const item = byAlias.get(alias);
        if (!item) continue;
        const key = `${item.username}@${item.host}:${item.port}`;
        const existingId = existingByKey.get(key);
        if (existingId) {
          createdIds.set(alias, existingId);
          continue;
        }
        let jumpServerId: string | null = null;
        if (item.proxyJump) {
          const resolvedJumpId =
            createdIds.get(item.proxyJump) ??
            existingByName.get(item.proxyJump) ??
            (() => {
              const jumpCandidate = byAlias.get(item.proxyJump);
              return jumpCandidate
                ? existingByKey.get(`${jumpCandidate.username}@${jumpCandidate.host}:${jumpCandidate.port}`)
                : undefined;
            })();
          if (!resolvedJumpId) {
            throw new AppError(ErrorCode.SshJumpInvalid, 'SSH config ProxyJump target could not be resolved', {
              alias,
              proxyJump: item.proxyJump,
            });
          }
          jumpServerId = resolvedJumpId;
        }
        const id = randomUUID();
        repo.save(
          {
            name: item.alias,
            environment,
            host: item.host,
            port: item.port,
            username: item.username,
            authKind: item.authKind,
            keyPath: item.keyPath,
            initialDirectory: '',
            projectIds,
            notes: '',
            jumpServerId,
          },
          id,
          now,
          now,
          null,
          null,
        );
        createdIds.set(alias, id);
        existingByKey.set(key, id);
        existingByName.set(item.alias, id);
        savedIds.push(id);
      }
    });
    for (const id of savedIds) changed(id);
    return { items: savedIds.map((id) => describe(repo.get(id))) };
  }

  return {
    async list() {
      return { items: repo.list().map(describe), agentAvailable: await agentAvailable(socket()) };
    },
    discoverConfig,
    importConfig,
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
      if (repo.list().some((other) => other.jumpServerId === id)) {
        throw new AppError(ErrorCode.SshJumpInvalid, 'SSH jump server is still referenced by another server', { id });
      }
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
