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
export const localCheckSchema = z.enum(['reminder', 'clock', 'git', 'recent']);
export type LocalCheck = z.infer<typeof localCheckSchema>;
export const ruleSpecSchema = z
  .object({
    title: z.string().trim().min(1).max(100),
    instruction: note,
    frequency: ruleFrequencySchema,
    changesOnly: z.boolean(),
    check: checkTargetSchema.optional(),
    local: localCheckSchema
      .optional()
      .describe(
        'Local source only. Omit when a specific task, build or service must be bound. For git use stopWhen clean or dirty.',
      ),
    endAt: z.int().positive().max(8640000000000000).optional(),
    maxRuns: z.int().positive().max(100000).optional(),
    stopWhen: note.optional(),
  })
  .refine((s) => !s.check || !s.local, 'Choose one evidence source');
export type RuleSpec = z.infer<typeof ruleSpecSchema>;
// 服务响应码与业务成功是独立条件。只接受一次观察可以完整验证的表达式，
// 否定、多次采样和多个状态码不能靠抽取文本里的第一个数字解释。
export function checkCondition(
  kind: NonNullable<RuleSpec['check']>['kind'] | LocalCheck | undefined,
  stopWhen?: string,
) {
  if (!stopWhen?.trim() || !kind) return;
  if (kind === 'git') return stopWhen === 'clean' ? 'success' : stopWhen === 'dirty' ? 'failure' : 'unsupported';
  if (kind === 'reminder' || kind === 'clock' || kind === 'recent') return 'unsupported';
  const value = stopWhen
    .trim()
    .replace(/[。.!！]$/u, '')
    .trim()
    .replace(/^(?:首次|第一次|一旦|当)\s*/u, '')
    .replace(/\s*(?:时|后|就|即)?(?:通知(?:我)?(?:并|后)?(?:停止|结束)?|停止|结束)$/u, '')
    .trim();
  const code = /^(?:返回\s*)?(?:HTTP\s*(?:状态码)?|状态码)\s*(?:为|等于|=|:|：)?\s*([245]\d{2})$/iu.exec(value);
  if (code && kind === 'service') {
    const http = Number(code[1]);
    if (http !== 401 && http !== 403) return http;
  }
  if (
    /^(?:服务|接口|网关|构建|任务)?(?:已)?(?:恢复(?:正常|可用)?|成功|完成|通过|可用|就绪|正常)$|^(?:healthy|available|success|successful|passed|completed)$/iu.test(
      value,
    )
  )
    return 'success' as const;
  if (/^(?:服务|接口|网关|构建|任务)?(?:失败|不可用|异常)$|^(?:failed|failure|unavailable)$/iu.test(value))
    return 'failure' as const;
  return 'unsupported' as const;
}
export function ruleEvidenceSource(spec: RuleSpec) {
  const condition = checkCondition(spec.check?.kind ?? spec.local, spec.stopWhen);
  if (condition === 'unsupported') return { kind: 'missing' as const, problem: 'condition' as const };
  if (spec.check) return { kind: 'bound' as const, target: spec.check, condition };
  if (spec.local) return { kind: 'local' as const, local: spec.local, condition };
  return { kind: 'missing' as const, problem: 'target' as const };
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
export const sessionRulesInput = z
  .object({ id: id.optional(), before, ruleId: id.optional(), view: z.literal('clock').optional() })
  .refine((q) => !q.ruleId || (!!q.id && !q.before && !q.view), 'A rule preview needs its conversation');
export const sessionRuleRunsInput = conversationRef.extend({ ruleId: id, before, runId: id.optional() });
export const sessionRulesResult = z.object({
  now: z.int(),
  zone: z.string(),
  items: z.array(sessionRuleSchema),
  next: z.int().nullable(),
});
export const sessionRuleRunsResult = z.object({ items: z.array(sessionRuleRunSchema), next: z.int().nullable() });
