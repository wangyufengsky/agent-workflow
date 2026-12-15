import { type AutomaticOrigin, DispatchKind as K } from '@aw/shared';
import { Button } from '../../components/button.tsx';
import { EXCHANGE_COPY as C, DELIVERY_LABEL } from '../../copy/continuity.ts';
import { RULES_COPY } from '../../copy/session-rules.ts';
import s from './continuity.module.css';
import { openPanel, openWorkspaceTab } from './workspace-state.ts';

export function ReturnOrigin({ id, origin }: { id: string; origin: AutomaticOrigin }) {
  if (origin.kind === K.Schedule)
    return (
      <Button
        variant="ghost"
        size="sm"
        icon="clock"
        onClick={() => openWorkspaceTab(id, { kind: 'ruleRun', id: origin.runId, ruleId: origin.ruleId })}
      >
        {RULES_COPY.runHistory}
      </Button>
    );
  const delegated = origin.kind === K.Delegation;
  const requests = origin.kind === K.Result ? [origin.requestId] : origin.requests;
  return (
    <div className={s.wrap}>
      {origin.kind === K.Resume && (
        <Button size="sm" icon="clock" variant="ghost" onClick={() => openPanel(id, 'collaboration')}>
          {C.waitReason} · {origin.reason}
        </Button>
      )}
      {requests.map((key) => (
        <Button
          key={key}
          variant="ghost"
          size="sm"
          icon="message"
          onClick={() => openWorkspaceTab(id, { kind: delegated ? 'delegation' : 'exchange', id: key })}
        >
          {delegated ? DELIVERY_LABEL.delegation : C.requests} · {key.slice(0, 8)}
        </Button>
      ))}
    </div>
  );
}
