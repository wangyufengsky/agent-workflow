import { ConditionWaitStatus as S } from '../enums/assistant.ts';
import { defineMachine } from './define.ts';
export const ConditionWaitEvent = {
  Pause: 'pause',
  Resume: 'resume',
  Cancel: 'cancel',
  Expire: 'expire',
  Accept: 'accept',
} as const;
export type ConditionWaitEvent = (typeof ConditionWaitEvent)[keyof typeof ConditionWaitEvent];
const E = ConditionWaitEvent;
export const conditionWaitMachine = defineMachine<S, ConditionWaitEvent>({
  entity: 'condition_wait',
  states: Object.values(S),
  events: Object.values(E),
  initial: [S.Pending],
  table: {
    [S.Pending]: { [E.Pause]: [S.Paused], [E.Cancel]: [S.Cancelled], [E.Expire]: [S.Expired], [E.Accept]: [S.Woken] },
    [S.Paused]: { [E.Resume]: [S.Pending], [E.Cancel]: [S.Cancelled], [E.Expire]: [S.Expired] },
    [S.Cancelled]: {},
    [S.Woken]: {},
    [S.Expired]: {},
  },
});
