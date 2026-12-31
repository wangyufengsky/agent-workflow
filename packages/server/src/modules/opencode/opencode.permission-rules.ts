import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AppError, ErrorCode, type PermissionRule, Platform } from '@aw/shared';
import { z } from 'zod';
import { host } from '../../core/platform.ts';
import { OFFLINE_CONFIG } from './opencode.config.ts';

/** OpenCode V1 Permission.disabled 与 Wildcard.match 对工具名称的规则。最后一条匹配的全参数 deny 隐藏工具。 */
function matches({ permission }: PermissionRule, name: string) {
  // OpenCode 只把 * 和 ? 视为通配符。
  const key = host.os === Platform.Win32 ? permission.toLowerCase() : permission;
  const target = host.os === Platform.Win32 ? name.toLowerCase() : name;
  const pattern = key.replace(/ \*$/, '');
  if (pattern === target || pattern === '*') return true;
  return /^[\w?*-]+$/.test(pattern) && /[?*]/.test(pattern) && posix.matchesGlob(target, pattern);
}

export function lastToolRule(rules: PermissionRule[], name: string) {
  return rules.findLast((rule) => matches(rule, name));
}

const search = 'websearch';
const deny: PermissionRule = { permission: search, pattern: '*', action: OFFLINE_CONFIG.permission.websearch };
const denies = (rule: PermissionRule | undefined) => rule?.action === 'deny' && rule.pattern === '*';

export type SessionPolicy = { applied: PermissionRule[]; metadata: Record<string, unknown> };
const boundary = z.object({ from: z.number().int().nonnegative(), through: z.number().int().nonnegative() });

export function searchMetadata(from: number, through: number) {
  return { awWebsearch: { from, through } };
}

export function sessionPermissions(permission: PermissionRule[], offline: boolean) {
  if (!offline || denies(lastToolRule(permission, search))) return permission;
  return [...permission, deny];
}

// OpenCode 1.19 的 session.update 追加权限。用下标标识 AW 自己补入的搜索规则，
// 区分其他客户端后来设置的同名限制。记录首次覆盖前的长度和最近一次写入后的长度。
export async function reconcilePermissions(
  permission: PermissionRule[],
  offline: boolean,
  { applied, metadata }: SessionPolicy,
  defaults: () => Promise<PermissionRule[] | undefined>,
) {
  let effective = sessionPermissions(permission, offline);
  const prior = lastToolRule(applied, search);
  let from = applied.length;
  if (!lastToolRule(permission, search) && prior) {
    const marker = boundary.safeParse(metadata.awWebsearch);
    const owned =
      marker.success &&
      marker.data.from < marker.data.through &&
      marker.data.through === applied.lastIndexOf(prior) + 1;
    // 已发出的旧版没有标记，只识别完整的离线权限块。
    const legacy =
      !Object.keys(metadata).length && isDeepStrictEqual(applied.slice(-permission.length - 1), [...permission, deny]);
    if (owned) from = marker.data.from;
    if (legacy) from = 0;
    if (!owned && !legacy && denies(prior)) effective = permission;
    if ((owned || legacy) && !offline) {
      // 恢复目录中当前角色的完整策略，包括宿主的 deny、ask 和更具体的匹配项。
      const rules = await defaults();
      if (!rules) throw new AppError(ErrorCode.AssistantAgentUnavailable, 'OpenCode agent unavailable');
      const applicable = [...rules, ...applied.slice(0, from)].filter((rule) => matches(rule, search));
      const start = applicable.findLastIndex((rule) => rule.pattern === '*');
      const restore: PermissionRule[] = applicable
        .slice(Math.max(0, start))
        .map((rule) => ({ ...rule, permission: search }));
      if (start < 0) restore.unshift({ permission: search, pattern: '*', action: 'ask' });
      effective = [...permission, ...restore];
    }
  }
  // 只比较最终权限的尾部，防止角色降级后把旧授权误判为仍然有效。
  if (!effective.length || isDeepStrictEqual(applied.slice(-effective.length), effective)) return;
  return {
    permission: effective,
    ...(effective !== permission && {
      metadata: { ...metadata, ...searchMetadata(from, applied.length + effective.length) },
    }),
  };
}
