import { z } from 'zod';
import { SessionScheduleKind, SessionScheduleStatus, SessionWaitStatus } from '../../enums/assistant.ts';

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
