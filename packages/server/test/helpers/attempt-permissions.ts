import { MCP_TOOL_PREFIX, McpToolName, type PermissionRule } from '@aw/shared';
import { expect } from 'vitest';

/** 检查原来的原生、外部和审批规则，额外的规则只能精确拒绝本次无权使用的执行工具。 */
export function expectAttemptPermissions(
  rules: readonly PermissionRule[] | undefined,
  base: readonly { permission: string; action: string; pattern: string }[],
  submit: McpToolName,
  denied: McpToolName[] = [],
) {
  expect(rules?.slice(0, base.length)).toEqual(base);
  const extra = rules?.slice(base.length) ?? [];
  expect(extra.length).toBeGreaterThan(0);
  const names = new Set(extra.map(({ permission }) => permission));
  expect(names.size).toBe(extra.length);
  expect(names.has(MCP_TOOL_PREFIX + submit)).toBe(false);
  for (const name of denied) expect(names.has(MCP_TOOL_PREFIX + name)).toBe(true);
  const known = new Set(Object.values(McpToolName).map((name) => MCP_TOOL_PREFIX + name));
  for (const rule of extra) {
    expect(known.has(rule.permission)).toBe(true);
    expect(rule).toMatchObject({ pattern: '*', action: 'deny' });
  }
}
