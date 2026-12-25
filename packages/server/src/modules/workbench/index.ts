import { ServerEventType } from '@aw/shared';
import type { EventBus } from '../../core/event-bus.ts';
import { workbenchOperations } from './workbench.operations.ts';
import { createWorkbenchScheduler } from './workbench.scheduler.ts';
import { createWorkbenchService, type WorkbenchServiceDeps } from './workbench.service.ts';

export { createWorkbenchAiRunner, type WorkbenchAiRunnerDeps } from './workbench.ai-runner.ts';
export type { WorkbenchAiReportInput, WorkbenchAiReportRunner, WorkbenchService } from './workbench.service.ts';

export function createWorkbenchModule(deps: WorkbenchServiceDeps & { events: EventBus }) {
  const service = createWorkbenchService(deps);
  const scheduler = createWorkbenchScheduler({
    clock: deps.clock,
    log: deps.log,
    timeZone: deps.timeZone,
    settings: deps.settings,
    service,
  });
  deps.events.subscribe((event) => {
    if (
      event.type === ServerEventType.SettingsUpdated &&
      event.data.keys.some((k) => k === 'workbench.scheduleDaily' || k === 'workbench.scheduleWeekly')
    ) {
      scheduler.rearm();
    }
  });
  return { service, scheduler, operations: workbenchOperations(service) };
}
