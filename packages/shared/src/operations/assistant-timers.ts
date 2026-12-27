import { z } from 'zod';
import {
  conditionWaitSchema,
  sessionSchedulePatchSchema,
  sessionScheduleSchema,
  sessionWaitSchema,
} from '../contracts/api/assistant-timers.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const schedule = z.object({ scheduleId: z.string().min(1) });
const path = '/assistant/session-schedules/:scheduleId';

export const listSessionTimersOp = defineOperationContract({
  ...common,
  id: 'assistant.listSessionTimers',
  title: 'op.assistant.listSessionTimers',
  description: 'List pending waits and schedules for one conversation or all conversations',
  input: z.object({ conversationId: z.string().min(1).optional() }),
  output: z.object({
    waits: z.array(sessionWaitSchema),
    schedules: z.array(sessionScheduleSchema),
    conditions: z.array(conditionWaitSchema).optional(),
  }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/timers' },
});
export const updateSessionScheduleOp = defineOperationContract({
  ...common,
  id: 'assistant.updateSessionSchedule',
  title: 'op.assistant.updateSessionSchedule',
  description: 'Edit, pause or resume a conversation schedule',
  input: sessionSchedulePatchSchema.extend(schedule.shape),
  output: sessionScheduleSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path },
});
export const deleteSessionScheduleOp = defineOperationContract({
  ...common,
  id: 'assistant.deleteSessionSchedule',
  title: 'op.assistant.deleteSessionSchedule',
  description: 'Remove a conversation schedule',
  input: schedule,
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'DELETE', path },
});
export const cancelSessionWaitOp = defineOperationContract({
  ...common,
  id: 'assistant.cancelSessionWait',
  title: 'op.assistant.cancelSessionWait',
  description: 'Cancel the pending wait for a conversation',
  input: z.object({ waitId: z.string().min(1) }),
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/waits/:waitId/cancel' },
});

export const updateConditionWaitOp = defineOperationContract({
  ...common,
  id: 'assistant.updateConditionWait',
  title: 'op.assistant.updateConditionWait',
  description: 'Pause, resume or cancel a one-time conditional wake-up',
  input: z.strictObject({ waitId: z.string().min(1), action: z.enum(['pause', 'resume', 'cancel']) }),
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/condition-waits/:waitId' },
});

export const sessionTimerOperations = [
  updateConditionWaitOp,
  listSessionTimersOp,
  updateSessionScheduleOp,
  deleteSessionScheduleOp,
  cancelSessionWaitOp,
] as const;
