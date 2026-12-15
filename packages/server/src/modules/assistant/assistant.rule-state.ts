import type { RuleIssue, RuleReport, RuleSpec } from '@aw/shared';
import type { sessionRuleRuns, sessionRules } from './assistant.rules.table.ts';

export { corruptedRule } from './assistant.rule-json.ts';
export type StoredRule = typeof sessionRules.$inferSelect;
export type StoredRun = typeof sessionRuleRuns.$inferSelect;
export type Rule = StoredRule & { spec: RuleSpec };
export type Run = StoredRun & { spec: RuleSpec; report: RuleReport | null };

export function validRule(row: StoredRule): row is Rule {
  return !('issue' in row.spec);
}
export function runIssue(row: StoredRun): RuleIssue | undefined {
  if ('issue' in row.spec) return row.spec.issue;
  if (!row.report) return;
  if ('issue' in row.report) return row.report.issue;
  if (row.report.runId !== row.id || row.report.revision !== row.revision)
    return { field: 'report', reason: 'reference' };
}
export function validRun(row: StoredRun): row is Run {
  return !runIssue(row);
}
