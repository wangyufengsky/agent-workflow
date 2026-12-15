import { z } from 'zod';
import { scheduleRunTriggerSchema } from '../../enums/schedule.ts';
import { ReportDisposition, RuleAction, RuleRunStatus, SessionRuleStatus } from '../../enums/session-rules.ts';
import { conversationRef } from './continuity.ts';
import { scheduleFrequencySchema } from './schedules.ts';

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
  endAt: z.int().positive().max(8640000000000000).optional(),
  maxRuns: z.int().positive().max(100000).optional(),
  stopWhen: note.optional(),
});
export type RuleSpec = z.infer<typeof ruleSpecSchema>;
export const ruleCommandSchema = conversationRef
  .extend({
    action: z.enum(RuleAction),
    clientKey: id,
    ruleId: id.optional(),
    revision: z.int().positive().optional(),
    spec: ruleSpecSchema.optional(),
    runId: id.optional(),
  })
  .refine(
    (v) =>
      (v.action === 'create' ? !v.ruleId && !v.revision : !!v.ruleId && !!v.revision) &&
      (v.action === 'create' || v.action === 'edit') === !!v.spec &&
      (v.action === 'stop') === !!v.runId,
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
export const sessionRuleRunSchema = z.object({
  ordinal: z.int(),
  id,
  ruleId: id,
  revision: z.int(),
  spec: ruleSpecSchema,
  status: z.enum(RuleRunStatus),
  trigger: scheduleRunTriggerSchema,
  dueAt: z.int(),
  missed: z.int(),
  startedAt: z.int().nullable(),
  finishedAt: z.int().nullable(),
  turnId: z.int().nullable(),
  problem: z.string().nullable(),
  report: ruleReportSchema.nullable(),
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
  spec: ruleSpecSchema,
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
export const sessionRulesInput = z.object({ id: id.optional(), before });
export const sessionRuleRunsInput = conversationRef.extend({ ruleId: id, before, runId: id.optional() });
export const sessionRulesResult = z.object({ items: z.array(sessionRuleSchema), next: z.int().nullable() });
export const sessionRuleRunsResult = z.object({ items: z.array(sessionRuleRunSchema), next: z.int().nullable() });
