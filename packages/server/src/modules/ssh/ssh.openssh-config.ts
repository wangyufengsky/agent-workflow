import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { SshAuthKind, type SshConfigCandidate, type SshConfigDiscovery } from '@aw/shared';
import { insideDir } from '../../core/output-path.ts';

type Condition =
  | { kind: 'host'; patterns: string[] }
  | { kind: 'target_host'; patterns: string[] }
  | { kind: 'unsupported_match'; hostPatterns?: string[]; originalHostPatterns?: string[] };

type Block = { conditions: Condition[]; discoveryPatterns: string[]; options: Map<string, string[]> };

const MAX_INCLUDE_DEPTH = 3;
const DEFAULT_SSH_PORT = 22;

function expandHome(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
  return value;
}

function splitDirective(raw: string): { key: string; value: string } | null {
  let line = '';
  let inQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      inQuote = !inQuote;
      line += ch;
    } else if (ch === '#' && !inQuote) {
      break;
    } else {
      line += ch;
    }
  }
  const trimmed = line.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/u);
  if (!match?.[1] || !match[2]) return null;
  return { key: match[1].toLowerCase(), value: match[2].trim() };
}

function unquote(token: string): string {
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) return token.slice(1, -1);
  return token;
}

function tokenize(value: string): string[] {
  return (value.match(/"[^"]*"|\S+/gu) ?? []).map(unquote);
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${escaped}$`, 'u');
}

function matchesHost(alias: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    if (!globToRegex(pattern).test(alias)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function expandInclude(pattern: string, sshDir: string, home: string): string[] {
  const expanded = expandHome(pattern, home);
  const full = isAbsolute(expanded) ? expanded : resolve(sshDir, expanded);
  const wildIndex = full.search(/[*?]/u);
  if (wildIndex < 0) return [full];
  const sepIndex = full.lastIndexOf('/', wildIndex);
  const dir = sepIndex >= 0 ? full.slice(0, sepIndex || 1) : sshDir;
  const leafPattern = sepIndex >= 0 ? full.slice(sepIndex + 1) : full;
  if (leafPattern.includes('/') || !existsSync(dir)) return [];
  const regex = globToRegex(leafPattern);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && regex.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .sort();
}

function allowedInclude(target: string, sshDir: string): boolean {
  try {
    const real = realpathSync(target);
    const allowedRoots = [sshDir, '/etc/ssh'].flatMap((dir) => {
      try {
        return [realpathSync(dir)];
      } catch {
        return [];
      }
    });
    return allowedRoots.some((root) => insideDir(root, real));
  } catch {
    return false;
  }
}

function splitPatterns(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseMatchDirective(value: string): Condition[] {
  const tokens = tokenize(value);
  if (tokens.length === 1 && tokens[0]?.toLowerCase() === 'all') return [];
  const pairs: Array<{ key: string; pattern?: string }> = [];
  let hostPatterns: string[] | undefined;
  let originalHostPatterns: string[] | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (!raw) continue;
    const eq = raw.indexOf('=');
    const key = (eq >= 0 ? raw.slice(0, eq) : raw).toLowerCase();
    if (key === 'all' || key === 'canonical' || key === 'final') {
      pairs.push({ key });
      continue;
    }
    const val = eq >= 0 ? raw.slice(eq + 1) : tokens[i + 1];
    if (eq < 0 && val !== undefined) i++;
    pairs.push(val !== undefined ? { key, pattern: val } : { key });
    if (key === 'host' && val) hostPatterns = splitPatterns(val);
    if (key === 'originalhost' && val) originalHostPatterns = splitPatterns(val);
  }
  if (pairs.length === 1 && pairs[0]?.key === 'originalhost' && pairs[0].pattern) {
    return [{ kind: 'host', patterns: splitPatterns(pairs[0].pattern) }];
  }
  if (pairs.length === 1 && pairs[0]?.key === 'host' && pairs[0].pattern) {
    return [{ kind: 'target_host', patterns: splitPatterns(pairs[0].pattern) }];
  }
  return [
    {
      kind: 'unsupported_match',
      ...(hostPatterns ? { hostPatterns } : {}),
      ...(originalHostPatterns ? { originalHostPatterns } : {}),
    },
  ];
}

function parseFile(
  filePath: string,
  sshDir: string,
  home: string,
  depth: number,
  visited: Set<string>,
  enclosingConditions: readonly Condition[],
): Block[] {
  if (depth > MAX_INCLUDE_DEPTH || !existsSync(filePath)) return [];
  let real: string;
  try {
    real = realpathSync(filePath);
  } catch {
    return [];
  }
  if (visited.has(real)) return [];
  visited.add(real);

  const blocks: Block[] = [];
  let activeConditions: readonly Condition[] = enclosingConditions;
  let current: Block | null = null;
  const lines = readFileSync(real, 'utf8').split(/\r?\n/u);
  for (const raw of lines) {
    const parsed = splitDirective(raw);
    if (!parsed) continue;
    if (parsed.key === 'include') {
      for (const token of tokenize(parsed.value)) {
        for (const inc of expandInclude(token, sshDir, home)) {
          if (allowedInclude(inc, sshDir)) {
            blocks.push(...parseFile(inc, sshDir, home, depth + 1, visited, activeConditions));
          }
        }
      }
      // Keep the parent file's condition context, starting a fresh block for subsequent parent options so ordering matches OpenSSH.
      current = null;
      continue;
    }
    if (parsed.key === 'match') {
      activeConditions = [...enclosingConditions, ...parseMatchDirective(parsed.value)];
      current = null;
      continue;
    }
    if (parsed.key === 'host') {
      const patterns = tokenize(parsed.value);
      activeConditions = [...enclosingConditions, { kind: 'host', patterns }];
      current = { conditions: [...activeConditions], discoveryPatterns: patterns, options: new Map() };
      blocks.push(current);
      continue;
    }
    if (!current) {
      current = { conditions: [...activeConditions], discoveryPatterns: [], options: new Map() };
      blocks.push(current);
    }
    const existing = current.options.get(parsed.key) ?? [];
    existing.push(parsed.value);
    current.options.set(parsed.key, existing);
  }
  return blocks;
}

function defaultUsername(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.USER ?? env.USERNAME;
  if (fromEnv) return fromEnv;
  try {
    return userInfo().username;
  } catch {
    return 'root';
  }
}

function parsePort(raw: string | undefined): number {
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : DEFAULT_SSH_PORT;
}

function normalizeProxyJump(raw: string | undefined): {
  proxyJump: string | null;
  unsupportedReason: 'multi_jump_raw' | null;
} {
  if (!raw) return { proxyJump: null, unsupportedReason: null };
  const value = unquote(raw).trim();
  if (!value || value.toLowerCase() === 'none') return { proxyJump: null, unsupportedReason: null };
  const hops = value
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (hops.length === 1) return { proxyJump: hops[0] ?? null, unsupportedReason: null };
  return { proxyJump: hops[0] ?? null, unsupportedReason: 'multi_jump_raw' };
}

function conditionsMatch(
  conditions: readonly Condition[],
  alias: string,
  effectiveHost: string,
  allowUnsupported: boolean,
): boolean {
  for (const cond of conditions) {
    if (cond.kind === 'host' && !matchesHost(alias, cond.patterns)) return false;
    if (cond.kind === 'target_host' && !matchesHost(effectiveHost, cond.patterns)) return false;
    if (cond.kind === 'unsupported_match') {
      if (!allowUnsupported) return false;
      if (cond.originalHostPatterns && !matchesHost(alias, cond.originalHostPatterns)) return false;
      if (cond.hostPatterns && !matchesHost(effectiveHost, cond.hostPatterns)) return false;
    }
  }
  return true;
}

/** Reads `<home>/.ssh/config` safely without executing `ProxyCommand` directives. */
export function discoverOpenSshConfig(
  home: string | undefined,
  env: NodeJS.ProcessEnv,
  savedKeys: ReadonlySet<string>,
  hasAgent: boolean,
  savedNames: ReadonlySet<string> = new Set(),
): SshConfigDiscovery {
  if (!home) return { configPath: '', exists: false, items: [] };
  const sshDir = join(home, '.ssh');
  const configPath = join(sshDir, 'config');
  if (!existsSync(configPath)) return { configPath, exists: false, items: [] };

  const blocks = parseFile(configPath, sshDir, home, 0, new Set(), []);
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    for (const pattern of block.discoveryPatterns) {
      if (pattern.startsWith('!') || /[*?]/u.test(pattern) || seen.has(pattern)) continue;
      const validForHost = block.conditions.every(
        (cond) => cond.kind !== 'host' || matchesHost(pattern, cond.patterns),
      );
      if (!validForHost) continue;
      seen.add(pattern);
      aliases.push(pattern);
    }
  }

  const fallbackUser = defaultUsername(env);
  const items: SshConfigCandidate[] = aliases.map((alias) => {
    const resolvedOptions = new Map<string, string>();
    const identityFiles: string[] = [];
    let effectiveHost = alias;
    let hasResolvedHostName = false;
    let hasUnsupportedMatch = false;

    for (const block of blocks) {
      const containsUnsupported = block.conditions.some((cond) => cond.kind === 'unsupported_match');
      if (containsUnsupported) {
        if (block.options.size > 0 && conditionsMatch(block.conditions, alias, effectiveHost, true)) {
          hasUnsupportedMatch = true;
        }
        continue;
      }
      if (!conditionsMatch(block.conditions, alias, effectiveHost, false)) continue;
      for (const [key, values] of block.options) {
        if (key === 'identityfile') {
          for (const value of values) {
            const resolved = expandHome(unquote(value), home);
            identityFiles.push(isAbsolute(resolved) ? resolved : resolve(dirname(configPath), resolved));
          }
          continue;
        }
        if (!resolvedOptions.has(key) && values[0] !== undefined) {
          resolvedOptions.set(key, unquote(values[0]));
        }
      }
      if (!hasResolvedHostName) {
        const nextHost = resolvedOptions.get('hostname');
        if (nextHost !== undefined) {
          effectiveHost = nextHost.replaceAll('%h', alias);
          hasResolvedHostName = true;
        }
      }
    }

    const host = effectiveHost;
    const port = parsePort(resolvedOptions.get('port'));
    const username = resolvedOptions.get('user') ?? fallbackUser;
    const existingKey = identityFiles.find((file) => existsSync(file));
    const keyPath = existingKey ?? identityFiles[0] ?? '';
    const authKind = keyPath ? SshAuthKind.PrivateKey : hasAgent ? SshAuthKind.Agent : SshAuthKind.Password;
    const proxyCommand = resolvedOptions.get('proxycommand');
    const hasProxyCommand = proxyCommand !== undefined && proxyCommand.toLowerCase() !== 'none';
    const jump = normalizeProxyJump(resolvedOptions.get('proxyjump'));
    const alreadySaved = savedKeys.has(`${username}@${host}:${port}`);
    return {
      alias,
      host,
      port,
      username,
      authKind,
      keyPath: authKind === SshAuthKind.PrivateKey ? keyPath : '',
      proxyJump: jump.proxyJump,
      alreadySaved,
      unsupportedReason: hasProxyCommand
        ? 'proxy_command'
        : jump.unsupportedReason
          ? jump.unsupportedReason
          : hasUnsupportedMatch
            ? 'match_directive'
            : null,
    };
  });

  const byAlias = new Map(items.map((item) => [item.alias, item]));
  const hasInvalidJump = (alias: string, chain: Set<string>): boolean => {
    const item = byAlias.get(alias);
    if (!item) return false;
    if (!item.proxyJump) return false;
    if (item.proxyJump.includes('@') || item.proxyJump.includes(':')) return true;
    if (chain.has(item.proxyJump)) return true;
    const target = byAlias.get(item.proxyJump);
    if (target) {
      if (target.unsupportedReason !== null) return true;
      return hasInvalidJump(target.alias, new Set([...chain, alias]));
    }
    return !savedNames.has(item.proxyJump);
  };

  for (const item of items) {
    if (
      item.unsupportedReason === null &&
      item.proxyJump !== null &&
      hasInvalidJump(item.alias, new Set([item.alias]))
    ) {
      item.unsupportedReason = 'unresolved_proxy_jump';
    }
  }

  return { configPath, exists: true, items };
}
