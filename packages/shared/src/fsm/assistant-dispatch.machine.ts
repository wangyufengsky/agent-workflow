import { DispatchEvent as E, DispatchStatus as S } from '../enums/continuity.ts';
import { defineMachine } from './define.ts';

// 只有尚未执行外部调用的领取能自动退回队列。发送结果未知时只能核对或显式关闭。
export const assistantDispatchMachine = defineMachine<S, E>({
  entity: 'assistant_dispatch',
  states: Object.values(S),
  events: Object.values(E),
  initial: [S.Pending],
  table: {
    [S.Pending]: { [E.Claim]: [S.Claimed], [E.Cancel]: [S.Cancelled], [E.Fail]: [S.Failed] },
    [S.Claimed]: { [E.Submit]: [S.Sending], [E.Release]: [S.Pending], [E.Cancel]: [S.Cancelled], [E.Fail]: [S.Failed] },
    [S.Sending]: { [E.Accept]: [S.Accepted], [E.Fail]: [S.Failed], [E.Unverified]: [S.Uncertain] },
    [S.Accepted]: { [E.Complete]: [S.Completed], [E.Interrupt]: [S.Interrupted], [E.Fail]: [S.Failed] },
    [S.Uncertain]: { [E.Acknowledge]: [S.Interrupted], [E.Accept]: [S.Accepted] },
    [S.Completed]: {},
    [S.Failed]: {},
    [S.Cancelled]: {},
    [S.Interrupted]: {},
  },
});
