import {
  SessionRuleEvent as E,
  RuleRunEvent as F,
  SessionRuleStatus as R,
  RuleRunStatus as S,
} from '../enums/session-rules.ts';
import { defineMachine } from './define.ts';

export const sessionRuleMachine = defineMachine<R, E>({
  entity: 'session_rule',
  states: Object.values(R),
  events: Object.values(E),
  initial: [R.Active],
  table: {
    [R.Active]: { [E.Pause]: [R.Paused], [E.Finish]: [R.Ended], [E.Remove]: [R.Deleted] },
    [R.Paused]: { [E.Resume]: [R.Active], [E.Finish]: [R.Ended], [E.Remove]: [R.Deleted] },
    [R.Ended]: { [E.Remove]: [R.Deleted] },
    [R.Deleted]: {},
  },
});
export const ruleRunMachine = defineMachine<S, F>({
  entity: 'session_rule_run',
  states: Object.values(S),
  events: Object.values(F),
  initial: [S.Pending, S.Skipped, S.Expired],
  table: {
    [S.Pending]: { [F.Start]: [S.Running], [F.Cancel]: [S.Cancelled], [F.Expire]: [S.Expired], [F.Fail]: [S.Failed] },
    [S.Running]: {
      [F.Complete]: [S.Unchanged, S.Changed, S.Satisfied, S.Blocked, S.Failed],
      [F.Interrupt]: [S.Interrupted],
      [F.Fail]: [S.Failed],
    },
    [S.Unchanged]: {},
    [S.Changed]: {},
    [S.Satisfied]: {},
    [S.Failed]: {},
    [S.Interrupted]: {},
    [S.Blocked]: {},
    [S.Cancelled]: {},
    [S.Skipped]: {},
    [S.Expired]: {},
  },
});
