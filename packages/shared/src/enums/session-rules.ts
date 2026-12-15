export const SessionRuleStatus = { Active: 'active', Paused: 'paused', Ended: 'ended', Deleted: 'deleted' } as const;
export type SessionRuleStatus = (typeof SessionRuleStatus)[keyof typeof SessionRuleStatus];
export const SessionRuleEvent = { Pause: 'pause', Resume: 'resume', Finish: 'finish', Remove: 'remove' } as const;
export type SessionRuleEvent = (typeof SessionRuleEvent)[keyof typeof SessionRuleEvent];
export const RuleAction = {
  Create: 'create',
  Edit: 'edit',
  Pause: 'pause',
  Resume: 'resume',
  Delete: 'delete',
  Run: 'run',
  Stop: 'stop',
} as const;
export type RuleAction = (typeof RuleAction)[keyof typeof RuleAction];
export const ReportDisposition = {
  Unchanged: 'unchanged',
  Changed: 'changed',
  Satisfied: 'satisfied',
  Blocked: 'blocked',
  Failed: 'failed',
} as const;
export type ReportDisposition = (typeof ReportDisposition)[keyof typeof ReportDisposition];
export const RuleRunStatus = {
  Pending: 'pending',
  Running: 'running',
  Unchanged: 'unchanged',
  Changed: 'changed',
  Satisfied: 'satisfied',
  Blocked: 'blocked',
  Failed: 'failed',
  Interrupted: 'interrupted',
  Cancelled: 'cancelled',
  Skipped: 'skipped',
  Expired: 'expired',
} as const;
export type RuleRunStatus = (typeof RuleRunStatus)[keyof typeof RuleRunStatus];
export const RuleRunEvent = {
  Start: 'start',
  Complete: 'complete',
  Fail: 'fail',
  Cancel: 'cancel',
  Expire: 'expire',
  Interrupt: 'interrupt',
} as const;
export type RuleRunEvent = (typeof RuleRunEvent)[keyof typeof RuleRunEvent];
