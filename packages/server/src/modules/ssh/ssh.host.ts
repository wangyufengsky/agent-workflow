import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { SshHostKey } from '@aw/shared';
import { execa } from 'execa';
import ssh2 from 'ssh2';

export function hostKey(raw: Buffer): SshHostKey | undefined {
  const parsed = ssh2.utils.parseKey(raw);
  if (parsed instanceof Error) return;
  return {
    algorithm: parsed.type,
    fingerprint: `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/u, '')}`,
  };
}

export function matchesHost(known: SshHostKey | null | undefined, actual: SshHostKey) {
  return known?.algorithm === actual.algorithm && known.fingerprint === actual.fingerprint;
}

/** 交给 OpenSSH 匹配散列地址、通配符和非默认端口。系统工具或记录不可用时仍须用户确认。 */
export async function knownHosts(home: string | undefined, host: string, port: number) {
  const keys: SshHostKey[] = [];
  const revoked: SshHostKey[] = [];
  const hosts = { keys, revoked };
  if (!home) return hosts;
  const name = port === 22 ? host : `[${host}]:${port}`;
  const result = await execa('ssh-keygen', ['-F', name.toLowerCase(), '-f', join(home, '.ssh', 'known_hosts')], {
    reject: false,
  });
  if (result.failed) return hosts;
  for (const line of result.stdout.split('\n')) {
    const fields = line.trim().split(/\s+/u);
    const marker = fields[0]?.startsWith('@') ? fields.shift() : undefined;
    if (fields[0] === '#' || (marker && marker !== '@revoked') || !fields[2]) continue;
    const key = hostKey(Buffer.from(fields[2], 'base64'));
    if (key && key.algorithm === fields[1]) (marker ? revoked : keys).push(key);
  }
  return hosts;
}
