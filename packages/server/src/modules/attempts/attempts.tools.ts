import { AttemptKind, MCP_TOOL_PREFIX, McpToolName, type PermissionRule } from '@aw/shared';
import { lastToolRule } from '../opencode/index.ts';

function denied(rules: PermissionRule[], permission: string) {
  const rule = lastToolRule(rules, permission);
  return rule?.action === 'deny' && rule.pattern === '*';
}

/** OC 1.19.0 的 session.update 追加权限，不能撤销之前的 deny。只写缺失的精确拒绝项。 */
export function attemptRestrictions(kind: AttemptKind, hidden: ReadonlySet<McpToolName>, rules: PermissionRule[]) {
  const additions: PermissionRule[] = [];
  for (const name of hidden) {
    // 大纲与逐页生成复用同一物理会话。两种提交始终由执行端按当前尝试校验，预算计入另一个定义。
    if (
      (kind === AttemptKind.DeckOutline && name === McpToolName.SubmitSlide) ||
      (kind === AttemptKind.DeckSlides && name === McpToolName.SubmitOutline)
    )
      continue;
    const permission = MCP_TOOL_PREFIX + name;
    if (!denied(rules, permission)) additions.push({ permission, pattern: '*', action: 'deny' });
  }
  return additions;
}

/** 不重发整份命令白名单。仅同步本轮来源限制和已选网络来源的离线开关。 */
export function researchChanges(saved: PermissionRule[], requested: PermissionRule[]) {
  const changes = requested.filter((rule) => rule.action === 'deny' && !denied(saved, rule.permission));
  for (const permission of ['webfetch', 'websearch']) {
    const current = lastToolRule(saved, permission);
    const next = requested.find((rule) => rule.permission === permission);
    if (next && current?.action !== next.action) changes.push(next);
    else if (!next && current?.action === 'allow') changes.push({ permission, pattern: '*', action: 'deny' });
  }
  return changes;
}
