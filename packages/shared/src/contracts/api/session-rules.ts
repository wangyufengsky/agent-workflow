import { z } from 'zod';
import { scheduleRunTriggerSchema } from '../../enums/schedule.ts';
import { ReportDisposition, RuleAction, RuleRunStatus, SessionRuleStatus } from '../../enums/session-rules.ts';
import { conversationRef } from './continuity.ts';
import { scheduleFrequencySchema } from './schedules.ts';
import { checkEvidenceSchema, checkTargetSchema } from './session-check.ts';

const id = z.string().trim().min(1).max(160);
const note = z.string().trim().min(1).max(2000);
export const ruleFrequencySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('once'),
      at: z.iso.datetime({ offset: true }).optional(),
      delaySeconds: z
        .int()
        .min(1)
        .max(365 * 86400)
        .optional(),
    })
    .refine((v) => !!v.at !== !!v.delaySeconds, 'Use one of at or delaySeconds'),
  z.object({ kind: z.literal('interval'), minutes: z.int().min(1).max(525600) }),
  scheduleFrequencySchema.options[0],
  scheduleFrequencySchema.options[1],
]);
export type RuleFrequency = z.infer<typeof ruleFrequencySchema>;
export const ruleSpecSchema = z.object({
  title: z.string().trim().min(1).max(100),
  instruction: note,
  frequency: ruleFrequencySchema,
  changesOnly: z.boolean(),
  check: checkTargetSchema.optional(),
  endAt: z.int().positive().max(8640000000000000).optional(),
  maxRuns: z.int().positive().max(100000).optional(),
  stopWhen: note.optional(),
});
export type RuleSpec = z.infer<typeof ruleSpecSchema>;
export function needsSpecificCheck(spec: Pick<RuleSpec, 'title' | 'instruction' | 'stopWhen' | 'check'>) {
  // 兼容旧版文字计划。明确指向外部对象但没有绑定读入口时，只能报告缺少授权目标。
  const text = [spec.title, spec.instruction, spec.stopWhen ?? ''].join(' ');
  return (
    !spec.check &&
    /(?:\bCI(?:\/CD)?\b|https?:\/\/|流水线|(?:指定|测试)构建|(?:固定|指定)编号.{0,12}构建|构建\s*(?:#|编号|ID|[A-Z]+[-_0-9]|[0-9])|\bbuild[ #:_-]+\w|(?:指定|测试|健康检查)服务|服务(?:是否|状态|可用性|健康|端点)|health[ -]?check)/iu.test(
      text,
    )
  );
}

export const ruleCommandSchema = conversationRef
  .extend({
    action: z.enum(RuleAction),
    clientKey: id,
    ruleId: id.optional(),
    revision: z.int().positive().optional(),
    spec: ruleSpecSchema.optional(),
    expectedZone: z.string().min(1).max(120).optional(),
    runId: id.optional(),
  })
  .refine(
    (v) =>
      (v.action === 'create' ? !v.ruleId && !v.revision : !!v.ruleId && !!v.revision) &&
      (v.action === 'create' || v.action === 'edit') === !!v.spec &&
      (v.action === 'run' || (v.action === 'stop') === !!v.runId),
    'Check action, rule ID, revision and run ID',
  );
export type RuleCommand = z.infer<typeof ruleCommandSchema>;
export const ruleReportSchema = z.object({
  runId: id,
  revision: z.int().positive(),
  disposition: z.enum(ReportDisposition),
  summary: note,
  evidence: note,
});
export type RuleReport = z.infer<typeof ruleReportSchema>;
export const ruleIssueSchema = z.object({
  field: z.enum(['spec', 'report']),
  reason: z.enum(['syntax', 'version', 'structure', 'enum', 'reference']),
});
export type RuleIssue = z.infer<typeof ruleIssueSchema>;
export const sessionRuleRunSchema = z.object({
  ordinal: z.int(),
  id,
  ruleId: id,
  revision: z.int(),
  spec: ruleSpecSchema.nullable(),
  issue: ruleIssueSchema.optional(),
  status: z.enum(RuleRunStatus),
  trigger: scheduleRunTriggerSchema,
  retryOf: id.nullable().optional(),
  dueAt: z.int(),
  missed: z.int(),
  startedAt: z.int().nullable(),
  finishedAt: z.int().nullable(),
  turnId: z.int().nullable(),
  problem: z.string().nullable(),
  report: ruleReportSchema.nullable(),
  observation: checkEvidenceSchema.optional(),
  tokens: z.int().nullable(),
  reportedCostUsd: z.number().nonnegative().nullable(),
  model: z.string().nullable(),
});
export type SessionRuleRunDTO = z.infer<typeof sessionRuleRunSchema>;
export const sessionRuleSchema = z.object({
  id,
  ordinal: z.int(),
  ownerId: id,
  projectId: z.string().nullable(),
  title: z.string(),
  revision: z.int(),
  status: z.enum(SessionRuleStatus),
  spec: ruleSpecSchema.nullable(),
  issue: ruleIssueSchema.optional(),
  used: z.int(),
  nextRunAt: z.int().nullable(),
  problem: z.string().nullable(),
  updatedAt: z.int(),
  zone: z.string(),
  latest: sessionRuleRunSchema.nullable(),
  openRun: sessionRuleRunSchema.nullable(),
});
export type SessionRuleDTO = z.infer<typeof sessionRuleSchema>;
const before = z.coerce.number().int().positive().optional();
export const sessionRulesInput = z.object({ id: id.optional(), before, view: z.literal('clock').optional() });
export const sessionRuleRunsInput = conversationRef.extend({ ruleId: id, before, runId: id.optional() });
export const sessionRulesResult = z.object({
  now: z.int(),
  zone: z.string(),
  items: z.array(sessionRuleSchema),
  next: z.int().nullable(),
});
export const sessionRuleRunsResult = z.object({ items: z.array(sessionRuleRunSchema), next: z.int().nullable() });
