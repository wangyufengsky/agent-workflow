import { z } from 'zod';
import { AutomationAction, DispatchKind, DispatchStatus } from '../../enums/continuity.ts';

export const conversationRef = z.object({ id: z.string().min(1) });
export const assistantDeliverySchema = z.object({
  id: z.int(),
  kind: z.enum(DispatchKind),
  status: z.enum(DispatchStatus),
  subjectId: z.string(),
  rootId: z.string().nullable(),
  ruleId: z.string().nullable(),
  waitReason: z.string().nullable(),
  originId: z.string().nullable(),
  turnId: z.int().nullable(),
  messageId: z.string().nullable(),
  sessionId: z.string().nullable(),
  problem: z.string().nullable(),
  createdAt: z.int(),
  updatedAt: z.int(),
});
export type AssistantDeliveryDTO = z.infer<typeof assistantDeliverySchema>;
export const automationSchema = z.object({
  paused: z.boolean(),
  generation: z.int(),
  deliveries: z.array(assistantDeliverySchema),
  queued: z.boolean(),
  uncertain: z.boolean(),
});
export type AutomationDTO = z.infer<typeof automationSchema>;
export const automationChangeSchema = conversationRef.extend({
  action: z.enum(AutomationAction),
  generation: z.int().nonnegative(),
  deliveryId: z.int().positive().optional(),
});
export type AutomationChange = z.infer<typeof automationChangeSchema>;
