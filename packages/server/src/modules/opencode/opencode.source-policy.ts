import { posix, relative, resolve } from 'node:path';
import { type PermissionRule, Platform } from '@aw/shared';
import { type Messages, sensitiveContext } from '@aw/shared/context';
import { host } from '../../core/platform.ts';
import type { OpencodeClient } from './opencode.client.ts';

const normalize = (name: string) => (host.os === Platform.Win32 ? name.replaceAll('\\', '/').toLowerCase() : name);
function covers(permission: string, tool: string) {
  const key = normalize(permission).replace(/ \*$/, '');
  const name = normalize(tool);
  return key === name || key === '*' || (/^[\w?*-]+$/.test(key) && /[?*]/.test(key) && posix.matchesGlob(name, key));
}
export function lastToolRule(rules: PermissionRule[], name: string) {
  return rules.findLast((rule) => covers(rule.permission, name));
}

type At = { sessionId: string; directory: string };
/** 能调用 recall 只说明入口可用。取原文前仍须重查源工具、具体路径与当前会话规则。 */
export async function sourcePolicy(client: OpencodeClient, at: At, agent?: string, signal?: AbortSignal) {
  const [session, role] = await Promise.all([
    client.sessionRules({ ...at, ...(signal && { signal }) }),
    agent ? client.agentRules(at.directory, agent, signal) : [],
  ]);
  const rules = [...(role ?? []), ...session];
  return (tool: string, input: unknown) => {
    if (!role || !tool || /_(?:recall|inspect_session_request|check_session_task)$/.test(tool)) return false;
    if (sensitiveContext.test(JSON.stringify(input))) return false;
    const path =
      typeof input === 'object' && input
        ? 'filePath' in input
          ? input.filePath
          : 'path' in input
            ? input.path
            : undefined
        : undefined;
    const paths =
      typeof path === 'string'
        ? [
            normalize(path),
            normalize(relative(at.directory, resolve(at.directory, path))),
            normalize(resolve(at.directory, path)),
          ]
        : [];
    function allowed(permission: string) {
      const match = rules.findLast((rule) => {
        if (!covers(rule.permission, permission)) return false;
        if (rule.pattern === '*') return true;
        if (!paths.length) return rule.action === 'deny';
        const pattern = normalize(rule.pattern);
        return paths.some((p) => p === pattern || posix.matchesGlob(p, pattern));
      });
      return match?.action !== 'deny';
    }
    return allowed(tool);
  };
}
/** 保持消息位置，已无权使用的整个工具批次不得作为可选摘要证据。 */
export async function summaryHistory(client: OpencodeClient, at: At, history: Messages, signal?: AbortSignal) {
  if (!history.some((m) => m.parts.some((p) => p.type === 'tool'))) return history;
  const user = history.findLast((m) => m.info.role === 'user')?.info;
  const agent = user?.role === 'user' ? user.agent : undefined;
  const allowed = await sourcePolicy(client, at, agent, signal);
  return history.map((m) =>
    m.parts.some((p) => p.type === 'tool' && !allowed(p.tool, p.state.input)) ? { ...m, parts: [] } : m,
  );
}
