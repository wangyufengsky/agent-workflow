import { WorkbenchReportStatus } from '../enums/workbench.ts';
import { defineMachine } from './define.ts';

export const WorkbenchReportEvent = {
  Finalize: 'finalize',
  Reopen: 'reopen',
} as const;
export type WorkbenchReportEvent = (typeof WorkbenchReportEvent)[keyof typeof WorkbenchReportEvent];

const S = WorkbenchReportStatus;
const E = WorkbenchReportEvent;

/** Daily/weekly report lifecycle (58 §4.2): only drafts may be overwritten by AI. */
export const workbenchReportMachine = defineMachine<WorkbenchReportStatus, WorkbenchReportEvent>({
  entity: 'workbenchReport',
  states: Object.values(WorkbenchReportStatus),
  events: Object.values(WorkbenchReportEvent),
  initial: [S.Draft],
  table: {
    [S.Draft]: { [E.Finalize]: [S.Finalized] },
    [S.Finalized]: { [E.Reopen]: [S.Draft] },
  },
});
