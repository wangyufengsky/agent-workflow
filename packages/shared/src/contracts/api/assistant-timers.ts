import { z } from 'zod';
import {
  ConditionWaitStatus,
  SessionScheduleKind,
  SessionScheduleStatus,
  SessionWaitStatus,
} from '../../enums/assistant.ts';

const text = z.string().trim().min(1);
export const sessionWaitInputSchema = z.object({
  delaySeconds: z.int().optional(),
  until: text.optional(),
  reason: text,
});
export type SessionWaitInput = z.infer<typeof sessionWaitInputSchema>;

export const sessionScheduleInputSchema = z.object({
  title: text,
  prompt: text,
  kind: z.enum(SessionScheduleKind),
  spec: text,
  maxRuns: z.int().positive().optional(),
});
export type SessionScheduleInput = z.infer<typeof sessionScheduleInputSchema>;

export const sessionSchedulePatchSchema = sessionScheduleInputSchema.partial().extend({
  maxRuns: z.int().positive().nullable().optional(),
  status: z.enum([SessionScheduleStatus.Active, SessionScheduleStatus.Paused]).optional(),
});
export type SessionSchedulePatch = z.infer<typeof sessionSchedulePatchSchema>;

const common = { id: z.string(), conversationId: z.string(), createdAt: z.number() };
export const sessionWaitSchema = z.object({
  ...common,
  wakeAt: z.number(),
  reason: z.string(),
  status: z.enum(SessionWaitStatus),
  settledAt: z.number().nullable(),
});
export type SessionWaitDTO = z.infer<typeof sessionWaitSchema>;

export const sessionScheduleSchema = sessionScheduleInputSchema.extend({
  ...common,
  status: z.enum(SessionScheduleStatus),
  maxRuns: z.number().nullable(),
  runCount: z.number(),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  updatedAt: z.number(),
});
export type SessionScheduleDTO = z.infer<typeof sessionScheduleSchema>;

const task = z.strictObject({ taskId: text });
const selection = z.strictObject({ caseId: text, version: z.int().positive().optional() });
export const conditionWaitInputSchema = z
  .strictObject({
    delivery: task
      .extend({
        mode: z.enum(['delivered', 'merged', 'pull_request', 'report_only', 'squash', 'merge', 'rebase']).optional(),
      })
      .optional(),
    regression: task
      .extend({
        runId: text,
        reportVersion: z.int().positive().optional(),
        cases: z.array(selection).min(1).optional(),
      })
      .optional(),
    target: z.strictObject({ deckId: text, slideId: text }).optional(),
    instruction: text,
    until: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((v) => v.delivery || v.regression, { message: 'Specify a delivery or regression run' });
export type ConditionWaitInput = z.infer<typeof conditionWaitInputSchema>;
export const conditionWaitReasonSchema = z.enum([
  'user',
  'archived',
  'unavailable',
  'denied',
  'failed',
  'cancelled',
  'delivery',
  'scope',
  'blocked',
  'not_run',
]);
export type ConditionWaitReason = z.infer<typeof conditionWaitReasonSchema>;
export const conditionProgressSchema = z.object({
  deliveryKey: text.optional(),
  slideTitle: z.string().optional(),
  deliveryMet: z.boolean(),
  regressionMet: z.boolean(),
});
export type ConditionProgress = z.infer<typeof conditionProgressSchema>;
export const conditionWaitSchema = conditionProgressSchema.extend({
  id: text,
  conversationId: text,
  sourceSeq: z.int().positive(),
  request: conditionWaitInputSchema,
  status: z.enum(ConditionWaitStatus),
  reason: conditionWaitReasonSchema.nullable(),
  queued: z.boolean(),
  createdAt: z.number(),
});
export type ConditionWaitDTO = z.infer<typeof conditionWaitSchema>;
