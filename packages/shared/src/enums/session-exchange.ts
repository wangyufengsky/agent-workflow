export const SESSION_MAX_AUTOMATIC_TURNS = 12;
export const SESSION_MAX_WAIT_DEPTH = 4;
export const SESSION_MAX_RELAYS = 12;
export const SESSION_MAX_FILES = 12;
export const SESSION_MAX_EXCERPTS = 12;
export const SESSION_SOURCE_CHARS = 16000;
export const SESSION_TIMELINE_LIMIT = 40;
export const SessionRequestStatus = {
  Pending: 'pending',
  Processing: 'processing',
  Clarification: 'clarification',
  Answered: 'answered',
  Notified: 'notified',
  Cancelled: 'cancelled',
  Failed: 'failed',
  Invalid: 'invalid',
} as const;
export type SessionRequestStatus = (typeof SessionRequestStatus)[keyof typeof SessionRequestStatus];
export const SessionRequestEvent = {
  Receive: 'receive',
  Clarify: 'clarify',
  Supply: 'supply',
  Answer: 'answer',
  Cancel: 'cancel',
  Fail: 'fail',
  Invalidate: 'invalidate',
} as const;
export type SessionRequestEvent = (typeof SessionRequestEvent)[keyof typeof SessionRequestEvent];
export const SessionMessageKind = {
  Question: 'question',
  Notice: 'notice',
  Clarify: 'clarify',
  Supplement: 'supplement',
  Answer: 'answer',
  Decline: 'decline',
} as const;
export type SessionMessageKind = (typeof SessionMessageKind)[keyof typeof SessionMessageKind];
export const SessionWaitMode = { Any: 'any', All: 'all', Time: 'time' } as const;
export type SessionWaitMode = (typeof SessionWaitMode)[keyof typeof SessionWaitMode];
export const SessionWaitStatus = {
  Proposed: 'proposed',
  Waiting: 'waiting',
  Satisfied: 'satisfied',
  Unfulfilled: 'unfulfilled',
  TimedOut: 'timed_out',
  Continued: 'continued',
  Cancelled: 'cancelled',
} as const;
export type SessionWaitStatus = (typeof SessionWaitStatus)[keyof typeof SessionWaitStatus];
export const SessionWaitEvent = {
  Activate: 'activate',
  Satisfy: 'satisfy',
  Exhaust: 'exhaust',
  Expire: 'expire',
  Continue: 'continue',
  Cancel: 'cancel',
} as const;
export type SessionWaitEvent = (typeof SessionWaitEvent)[keyof typeof SessionWaitEvent];
export const SessionRequestAction = { Cancel: 'cancel', Extend: 'extend' } as const;
export type SessionRequestAction = (typeof SessionRequestAction)[keyof typeof SessionRequestAction];
