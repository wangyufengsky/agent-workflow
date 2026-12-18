import {
  AppError,
  cancelSessionWaitOp,
  deleteSessionScheduleOp,
  ErrorCode,
  listSessionTimersOp,
  AssistantToolName as Name,
  type SessionScheduleInput,
  type SessionWaitInput,
  SessionScheduleStatus as Status,
  sessionScheduleInputSchema,
  sessionWaitInputSchema,
  updateSessionScheduleOp,
} from '@aw/shared';
import { z } from 'zod';
import { implement } from '../../core/operations/operations.ts';
import type { AssistantTimers } from './assistant.timers.ts';
import type { AssistantTool } from './assistant.tools.ts';

const cancel = z.object({ waitId: z.string().min(1).optional() });
const manage = sessionScheduleInputSchema.partial().extend({
  action: z.enum(['list', 'update', 'pause', 'resume', 'complete', 'delete']),
  scheduleId: z.string().min(1).optional(),
});

function manageSchedule(
  timers: AssistantTimers,
  id: string,
  { action, scheduleId, ...changes }: z.output<typeof manage>,
) {
  if (action === 'list') return { items: timers.list(id).schedules };
  if (!scheduleId) throw new AppError(ErrorCode.ValidationFailed, 'This action requires scheduleId');
  if (action === 'delete') {
    timers.remove(scheduleId, id);
    return { deleted: true };
  }
  if (action === 'update') return timers.update(scheduleId, changes, id);
  const status = { pause: Status.Paused, resume: Status.Active, complete: Status.Completed }[action];
  return timers.update(scheduleId, { status }, id);
}

export function sessionTimerTools(timers: AssistantTimers): AssistantTool[] {
  return [
    {
      name: Name.SessionWait,
      description:
        'Wake this conversation once in 5 seconds to 7 days. Set either delaySeconds or an ISO until and a reason. Replaces a pending wait. End this turn immediately afterwards to free the slot.',
      input: sessionWaitInputSchema,
      handler(input: SessionWaitInput, { conversation }) {
        return timers.wait(conversation.id, input);
      },
    },
    {
      name: Name.SessionWaitCancel,
      description: 'Cancel this conversation’s pending wait. Optionally require the given waitId.',
      input: cancel,
      handler({ waitId }: z.output<typeof cancel>, { conversation }) {
        return { cancelled: timers.cancel({ conversationId: conversation.id, waitId }) };
      },
    },
    {
      name: Name.SessionScheduleCreate,
      description:
        'Create an active task in this chat immediately. spec is a future ISO or epoch ms (once), positive minutes (interval), or five local cron fields. Set maxRuns to stop after a fixed count.',
      input: sessionScheduleInputSchema,
      handler(input: SessionScheduleInput, { conversation }) {
        return timers.create(conversation.id, input);
      },
    },
    {
      name: Name.SessionScheduleManage,
      description:
        'List schedules of this chat, or update, pause, resume, complete or delete one by scheduleId. Complete a schedule when its goal is met.',
      input: manage,
      handler(input: z.output<typeof manage>, { conversation }) {
        return manageSchedule(timers, conversation.id, input);
      },
    },
  ];
}

export function timerOperations(timers: AssistantTimers) {
  return [
    implement(listSessionTimersOp, ({ conversationId }) => timers.list(conversationId)),
    implement(updateSessionScheduleOp, ({ scheduleId, ...changes }) => timers.update(scheduleId, changes)),
    implement(deleteSessionScheduleOp, ({ scheduleId }) => timers.remove(scheduleId)),
    implement(cancelSessionWaitOp, ({ waitId }) => {
      timers.cancel({ waitId });
    }),
  ];
}
