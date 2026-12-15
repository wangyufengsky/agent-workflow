import { ServerEventType } from '@aw/shared';
import type { EventBus } from '../../core/event-bus.ts';
import { schedulesOperations } from './schedules.operations.ts';
import { createSchedulesService, type SchedulesServiceDeps } from './schedules.service.ts';
import { createScheduleTimer } from './schedules.timer.ts';

export { foldDueTimes, nextRunAfter } from './schedules.next.ts';
export type { SchedulesService } from './schedules.service.ts';
export type { ScheduleTimer } from './schedules.timer.ts';

/** The schedules and their timer, which starts once the API listens and re-arms whenever a schedule changes. */
export function createSchedulesModule(deps: SchedulesServiceDeps & { events: EventBus }) {
  const service = createSchedulesService(deps);
  let sessions: { nextDue: () => number | null; tick: (now: number) => void } | undefined;
  const timer = createScheduleTimer({
    clock: deps.clock,
    log: deps.log,
    nextDue() {
      const workflow = service.nextDue();
      const conversation = sessions?.nextDue();
      if (conversation == null) return workflow;
      return workflow === undefined ? conversation : Math.min(workflow, conversation);
    },
    async runDue() {
      try {
        sessions?.tick(deps.clock.now());
      } finally {
        await service.runDue();
      }
    },
  });
  deps.events.subscribe((event) => {
    if (event.type === ServerEventType.ScheduleUpdated) timer.rearm();
  });
  return {
    service,
    timer,
    operations: schedulesOperations(service),
    attachSessions(input: NonNullable<typeof sessions>) {
      sessions = input;
      timer.rearm();
    },
  };
}
