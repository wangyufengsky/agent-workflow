export const AutomationAction = {
  Pause: 'pause',
  Resume: 'resume',
  Stop: 'stop',
  Verify: 'verify',
  Acknowledge: 'acknowledge',
} as const;
export type AutomationAction = (typeof AutomationAction)[keyof typeof AutomationAction];

export const DispatchKind = {
  Outbox: 'outbox',
  Delegation: 'delegation',
  Incoming: 'incoming',
  Clarification: 'clarification',
  Result: 'result',
  Resume: 'resume',
  Schedule: 'schedule',
} as const;
export type DispatchKind = (typeof DispatchKind)[keyof typeof DispatchKind];

export const DispatchStatus = {
  Pending: 'pending',
  Claimed: 'claimed',
  Sending: 'sending',
  Accepted: 'accepted',
  Completed: 'completed',
  Cancelled: 'cancelled',
  Failed: 'failed',
  Interrupted: 'interrupted',
  Uncertain: 'uncertain',
} as const;
export type DispatchStatus = (typeof DispatchStatus)[keyof typeof DispatchStatus];

export const DispatchEvent = {
  Claim: 'claim',
  Release: 'release',
  Submit: 'submit',
  Accept: 'accept',
  Complete: 'complete',
  Cancel: 'cancel',
  Fail: 'fail',
  Interrupt: 'interrupt',
  Unverified: 'unverified',
  Acknowledge: 'acknowledge',
} as const;
export type DispatchEvent = (typeof DispatchEvent)[keyof typeof DispatchEvent];
