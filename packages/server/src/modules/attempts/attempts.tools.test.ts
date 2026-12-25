import { AttemptKind, MCP_TOOL_PREFIX, McpToolName, type PermissionRule } from '@aw/shared';
import { expect, it } from 'vitest';
import { attemptRestrictions, researchChanges } from './attempts.tools.ts';

const deny = (permission: string): PermissionRule => ({ permission, pattern: '*', action: 'deny' });
const hidden = new Set([McpToolName.SubmitSlide, McpToolName.SubmitPlan]);
const plan = deny(MCP_TOOL_PREFIX + McpToolName.SubmitPlan);
const slide = deny(MCP_TOOL_PREFIX + McpToolName.SubmitSlide);

it('只追加缺失的精确拒绝项，保留外部、原生和用户另行撤销的权限', () => {
  const rules = [deny('external_repo'), deny('edit'), slide];
  expect(attemptRestrictions(AttemptKind.Research, hidden, rules)).toEqual([plan]);
  expect(attemptRestrictions(AttemptKind.Research, hidden, [...rules, plan])).toEqual([]);
  expect(attemptRestrictions(AttemptKind.Research, hidden, [deny('*')])).toEqual([]);
  expect(attemptRestrictions(AttemptKind.Research, hidden, [deny('*'), { ...slide, action: 'allow' }])).toEqual([
    slide,
  ]);
  expect(attemptRestrictions(AttemptKind.Research, new Set(), rules)).toEqual([]);
});
it('同一文稿的物理会话只给两类提交保留切换空间，不追加任何授权', () => {
  expect(attemptRestrictions(AttemptKind.DeckOutline, hidden, [])).toEqual([plan]);
  const next = new Set([McpToolName.SubmitOutline, McpToolName.SubmitPlan]);
  expect(attemptRestrictions(AttemptKind.DeckSlides, next, [plan])).toEqual([]);
  expect(attemptRestrictions(AttemptKind.DeckSlides, next, [slide])).toEqual([plan]);
});
it('知识追问只写授权来源中变动的网络与文件限制，不叠加 Bash 规则和外部目录', () => {
  const web = { permission: 'websearch', action: 'allow', pattern: '*' } as const;
  const fetch = { ...web, permission: 'webfetch' };
  const shell = { ...web, permission: 'bash', pattern: 'pwd*' };
  const files = deny('read');
  const saved = [deny('external_repo'), shell, fetch, web];
  expect(researchChanges(saved, [shell, fetch, web])).toEqual([]);
  expect(researchChanges(saved, [files, fetch])).toEqual([files, deny('websearch')]);
  expect(researchChanges([...saved, files, deny('websearch')], [files, fetch])).toEqual([]);
  expect(researchChanges([shell, fetch], [shell, fetch, web])).toEqual([web]);
  expect(researchChanges([shell, fetch], [shell])).toEqual([deny('webfetch')]);
});
