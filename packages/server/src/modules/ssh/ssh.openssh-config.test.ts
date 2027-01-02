import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SshAuthKind } from '@aw/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverOpenSshConfig } from './ssh.openssh-config.ts';

const dirs: string[] = [];
function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'aw-ssh-config-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.ssh'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('discoverOpenSshConfig', () => {
  it('parses wildcards, quotes, = separators, ProxyJump, ProxyCommand, and first-match-wins', () => {
    const home = makeHome();
    const key = join(home, '.ssh', 'id_ed25519');
    writeFileSync(key, 'synthetic');
    writeFileSync(
      join(home, '.ssh', 'config'),
      `
Host bastion
  HostName="bastion.example.com"
  User=ops
  IdentityFile "~/.ssh/id_ed25519"

Host app-prod
  HostName 10.0.0.5 # inline comment
  ProxyJump bastion
  Port 2222

Host app-prod
  Port 2200

Host legacy
  HostName 10.0.0.9
  ProxyCommand ssh -W %h:%p gateway

# Global defaults
Host *
  User default-user
  Port 2222

Include conf.d/*.conf
Include ${join(home, 'outside.conf')}
`,
    );
    mkdirSync(join(home, '.ssh', 'conf.d'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'conf.d', 'extra.conf'), 'Host worker\n  HostName 10.0.0.8\n');
    writeFileSync(join(home, 'outside.conf'), 'Host escaped\n  HostName 10.0.0.99\n');

    const result = discoverOpenSshConfig(home, { USER: 'me' }, new Set(['ops@bastion.example.com:2222']), false);
    expect(result.exists).toBe(true);
    expect(result.items.map((item) => item.alias)).toEqual(['bastion', 'app-prod', 'legacy', 'worker']);
    expect(result.items[0]).toMatchObject({
      alias: 'bastion',
      host: 'bastion.example.com',
      port: 2222,
      username: 'ops',
      authKind: SshAuthKind.PrivateKey,
      keyPath: key,
      proxyJump: null,
      alreadySaved: true,
      unsupportedReason: null,
    });
    expect(result.items[1]).toMatchObject({
      alias: 'app-prod',
      host: '10.0.0.5',
      port: 2222,
      username: 'default-user',
      proxyJump: 'bastion',
      alreadySaved: false,
      unsupportedReason: null,
    });
    expect(result.items[2]).toMatchObject({
      alias: 'legacy',
      unsupportedReason: 'proxy_command',
    });
    expect(result.items[3]).toMatchObject({
      alias: 'worker',
      host: '10.0.0.8',
    });
  });

  it('returns exists=false when config is missing', () => {
    const home = makeHome();
    const result = discoverOpenSshConfig(home, {}, new Set(), true);
    expect(result).toEqual({ configPath: join(home, '.ssh', 'config'), exists: false, items: [] });
  });

  it('scopes Match directives and marks unsupported Match blocks without leaking defaults', () => {
    const home = makeHome();
    writeFileSync(
      join(home, '.ssh', 'config'),
      `
Match host restricted
  User restricted-user

Match host corp exec "true"
  User corp-user

Host restricted
  HostName restricted.internal

Host corp
  HostName corp.internal

Host public
  HostName public.example.com
`,
    );
    const result = discoverOpenSshConfig(home, { USER: 'me' }, new Set(), false);
    const byAlias = new Map(result.items.map((item) => [item.alias, item]));
    expect(byAlias.get('restricted')).toMatchObject({ username: 'restricted-user', unsupportedReason: null });
    expect(byAlias.get('corp')).toMatchObject({ username: 'me', unsupportedReason: 'match_directive' });
    expect(byAlias.get('public')).toMatchObject({ username: 'me', unsupportedReason: null });
  });

  it('keeps enclosing Host context for included option files', () => {
    const home = makeHome();
    mkdirSync(join(home, '.ssh', 'conf.d'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'conf.d', 'app.conf'), 'HostName app.internal\nUser deploy\n');
    writeFileSync(
      join(home, '.ssh', 'config'),
      `
Host app
  Include conf.d/app.conf
  Port 2222

Host other
  HostName other.internal
`,
    );
    const result = discoverOpenSshConfig(home, { USER: 'me' }, new Set(), false);
    const byAlias = new Map(result.items.map((item) => [item.alias, item]));
    expect(byAlias.get('app')).toMatchObject({ host: 'app.internal', username: 'deploy', port: 2222 });
    expect(byAlias.get('other')).toMatchObject({ host: 'other.internal', username: 'me', port: 22 });
  });

  it('marks inline or unknown ProxyJump targets as unresolved_proxy_jump', () => {
    const home = makeHome();
    writeFileSync(
      join(home, '.ssh', 'config'),
      `
Host inline-target
  HostName 10.0.0.10
  ProxyJump ops@gateway.example:2222

Host missing-target
  HostName 10.0.0.11
  ProxyJump missing-box

Host saved-target
  HostName 10.0.0.12
  ProxyJump existing-jump
`,
    );
    const result = discoverOpenSshConfig(home, { USER: 'me' }, new Set(), false, new Set(['existing-jump']));
    const byAlias = new Map(result.items.map((item) => [item.alias, item]));
    expect(byAlias.get('inline-target')?.unsupportedReason).toBe('unresolved_proxy_jump');
    expect(byAlias.get('missing-target')?.unsupportedReason).toBe('unresolved_proxy_jump');
    expect(byAlias.get('saved-target')?.unsupportedReason).toBeNull();
  });
});
