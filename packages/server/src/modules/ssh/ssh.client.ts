import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { AppError, ErrorCode, SshAuthKind, type SshConfig, type SshHostKey } from '@aw/shared';
import ssh2, { type Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';

// 由 SSH 库检测没有产生 close 的断网，避免工作台一直把失联连接显示为可用。
const KEEPALIVE_MS = 15_000;
export type SshConnection = { client: Client; id: string; sftp: boolean; safeReplace: boolean | null; active: boolean };
export const disconnected = () => new AppError(ErrorCode.SshDisconnected, 'SSH connection is no longer active');
const authFailed = () => new AppError(ErrorCode.SshAuthenticationFailed, 'Check SSH credentials or key file');
const unreachable = () => new AppError(ErrorCode.SshConnectionFailed, 'Could not establish the SSH connection');
const missingAgent = () => new AppError(ErrorCode.SshAgentUnavailable, 'SSH Agent is unavailable or empty');

export async function agentAvailable(socket: string | undefined) {
  if (!socket) return false;
  return new Promise<boolean>((resolve) =>
    new ssh2.OpenSSHAgent(socket).getIdentities((err, keys) => resolve(!err && !!keys?.length)),
  );
}

async function authentication(
  config: SshConfig,
  secret: string | undefined,
  socket: string | undefined,
): Promise<ConnectConfig> {
  switch (config.authKind) {
    case SshAuthKind.Password:
      if (!secret) throw authFailed();
      return { password: secret };
    case SshAuthKind.PrivateKey:
      try {
        if (!isAbsolute(config.keyPath) || !(await stat(config.keyPath)).isFile()) throw authFailed();
        return { privateKey: await readFile(config.keyPath), ...(secret ? { passphrase: secret } : {}) };
      } catch {
        throw authFailed();
      }
    case SshAuthKind.Agent:
      if (!socket || !(await agentAvailable(socket))) throw missingAgent();
      return { agent: socket };
  }
}

export function matchesHost(known: SshHostKey | null | undefined, actual: SshHostKey) {
  return known?.algorithm === actual.algorithm && known.fingerprint === actual.fingerprint;
}

/** 库在认证前调用 hostVerifier。未核实或变更直接拒绝握手，用户核对后用同一指纹重新连接。 */
export async function login(
  config: SshConfig,
  secret: string | undefined,
  socket: string | undefined,
  known: SshHostKey | null,
) {
  const auth = await authentication(config, secret, socket);
  const { host, port, username } = config;
  const client = new ssh2.Client();
  let key: SshHostKey | undefined;
  let failure: AppError | undefined;
  return new Promise<{ client: Client; hostKey: SshHostKey }>((resolve, reject) => {
    client.on('error', (err) => {
      reject(failure ?? ('level' in err && err.level === 'client-authentication' ? authFailed() : unreachable()));
    });
    client.once('close', () => reject(failure ?? unreachable()));
    client.once('ready', () => {
      if (key) resolve({ client, hostKey: key });
      else {
        client.end();
        reject(unreachable());
      }
    });
    try {
      client.connect({
        host,
        port,
        username,
        ...auth,
        keepaliveInterval: KEEPALIVE_MS,
        hostVerifier: (raw: Buffer) => {
          const parsed = ssh2.utils.parseKey(raw);
          if (parsed instanceof Error) return false;
          key = {
            algorithm: parsed.type,
            fingerprint: `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/u, '')}`,
          };
          if (matchesHost(known, key)) return true;
          failure = new AppError(ErrorCode.SshHostUnverified, 'Verify the SSH host key', {
            host,
            port,
            ...key,
            previous: known?.fingerprint,
          });
          return false;
        },
      });
    } catch {
      client.destroy();
      reject(config.authKind === SshAuthKind.PrivateKey ? authFailed() : unreachable());
    }
  });
}

/** 服务器目录是 POSIX 路径，作为单个字面参数交给登录 Shell。 */
export const inDirectory = (path: string, command: string) =>
  path
    ? `cd -- '${path.replaceAll("'", "'\\''")}' || exit $?
${command}`
    : command;
export function openPty(client: Client, directory: string) {
  return new Promise<ClientChannel>((resolve, reject) => {
    const ready = (error: Error | undefined, channel: ClientChannel) => {
      if (error) reject(new AppError(ErrorCode.SshTerminalFailed, 'SSH shell could not be opened'));
      else resolve(channel);
    };
    const pty = { term: 'xterm-256color', rows: 24, cols: 80 };
    if (directory) client.exec(inDirectory(directory, 'exec "$SHELL" -i'), { pty }, ready);
    else client.shell(pty, ready);
  });
}

/** ssh2 2.0 在 VERSION 包保留对端公告的扩展，ext_openssh_rename 本身在所有通道上都存在。 */
export function canReplace(session: SFTPWrapper & { _extensions?: Record<string, string> }) {
  return session._extensions?.['posix-rename@openssh.com'] === '1';
}
export function checkSftp(client: Client) {
  return new Promise<Pick<SshConnection, 'sftp' | 'safeReplace'>>((resolve) =>
    client.sftp((error, session) => {
      if (error) return resolve({ sftp: false, safeReplace: null });
      const safeReplace = canReplace(session);
      session.end();
      resolve({ sftp: true, safeReplace });
    }),
  );
}
