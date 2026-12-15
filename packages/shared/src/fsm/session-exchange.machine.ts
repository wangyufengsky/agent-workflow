import {
  SessionRequestEvent as E,
  SessionWaitEvent as F,
  SessionRequestStatus as R,
  SessionWaitStatus as W,
} from '../enums/session-exchange.ts';
import { defineMachine } from './define.ts';

const end = { [E.Cancel]: [R.Cancelled], [E.Fail]: [R.Failed], [E.Invalidate]: [R.Invalid] };
export const sessionRequestMachine = defineMachine<R, E>({
  entity: 'session_request',
  states: Object.values(R),
  events: Object.values(E),
  initial: [R.Pending, R.Notified],
  table: {
    [R.Pending]: { ...end, [E.Receive]: [R.Processing] },
    [R.Processing]: { ...end, [E.Supply]: [R.Pending], [E.Answer]: [R.Answered], [E.Clarify]: [R.Clarification] },
    [R.Clarification]: { ...end, [E.Supply]: [R.Pending] },
    [R.Answered]: {},
    [R.Notified]: {},
    [R.Cancelled]: {},
    [R.Failed]: {},
    [R.Invalid]: {},
  },
});
export const sessionWaitMachine = defineMachine<W, F>({
  entity: 'session_wait',
  states: Object.values(W),
  events: Object.values(F),
  initial: [W.Proposed],
  table: {
    [W.Proposed]: { [F.Activate]: [W.Waiting], [F.Cancel]: [W.Cancelled] },
    [W.Waiting]: {
      [F.Satisfy]: [W.Satisfied],
      [F.Exhaust]: [W.Unfulfilled],
      [F.Expire]: [W.TimedOut],
      [F.Continue]: [W.Continued],
      [F.Cancel]: [W.Cancelled],
    },
    [W.Satisfied]: {},
    [W.Unfulfilled]: {},
    [W.TimedOut]: {},
    [W.Continued]: {},
    [W.Cancelled]: {},
  },
});
