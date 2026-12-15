import { type AssistantConversationDTO, followUpSchema } from '@aw/shared';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { RULES_COPY as C } from '../../copy/session-rules.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { useSendMessage } from './assistant.queries.ts';
import { CheckFields } from './check-fields.tsx';
import s from './continuity.module.css';
import { useRuleClock } from './rule-clock.ts';
import { type CheckDraft, targetValue } from './rule-draft.ts';

export function FollowTask({ owner }: { owner: AssistantConversationDTO }) {
  const [open, show] = useState(false);
  return (
    <>
      <Button icon="clock" size="sm" disabled={owner.busy} onClick={() => show(true)}>
        {C.followUp}
      </Button>
      {open && <FollowForm owner={owner} close={() => show(false)} />}
    </>
  );
}

function FollowForm({ owner, close }: { owner: AssistantConversationDTO; close: () => void }) {
  const offline = useSettings()['network.offline'];
  const { now, zone, query } = useRuleClock();
  const [draft, change] = useState<CheckDraft>({ targetKind: 'build', targetId: '', targetAddress: '' });
  const [goal, write] = useState('');
  const [limit, count] = useState('3');
  const [duration, minutes] = useState('60');
  const [cost, cap] = useState('');
  const [saveReceipt, save] = useState(false);
  const send = useSendMessage();
  const plan = followUpSchema.safeParse({
    target: targetValue(draft),
    expiresAt: now + Number(duration) * 60000,
    maxChecks: Number(limit),
    saveReceipt,
    costLimitUsd: !offline && cost.trim() ? Number(cost) : undefined,
  });
  const disabled =
    !plan.success ||
    !goal.trim() ||
    !zone ||
    query.isError ||
    !Number.isSafeInteger(Number(duration)) ||
    Number(duration) < 1 ||
    Number(duration) > 366 * 1440 ||
    owner.busy ||
    (!owner.projectId && draft.targetKind === 'task');
  const submit = () => {
    if (disabled || !plan.success) return;
    send.mutate(
      { id: owner.id, text: goal.trim(), context: { page: 'home', params: {} }, followUp: plan.data },
      { onSuccess: close },
    );
  };
  return (
    <Dialog
      open
      scrollBody
      title={C.followUp}
      description={C.followHelp}
      onOpenChange={(v) => {
        if (!v && !send.isPending) close();
      }}
      footer={
        <>
          <Button disabled={send.isPending} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          <Button variant="primary" pending={send.isPending} disabled={disabled} onClick={submit}>
            {C.runFollow}
          </Button>
        </>
      }
    >
      <div className={s.form}>
        <label className={s.field}>
          {C.instruction}
          <textarea className="textarea" value={goal} maxLength={2000} onChange={(e) => write(e.target.value)} />
        </label>
        <CheckFields required draft={draft} update={(changes) => change({ ...draft, ...changes })} />
        <div className={s.pair}>
          <label className={s.field}>
            {C.checkCount}
            <input
              className="input"
              type="number"
              min={1}
              max={12}
              value={limit}
              onChange={(e) => count(e.target.value)}
            />
          </label>
          <label className={s.field}>
            {C.checkMinutes}
            <input
              className="input"
              type="number"
              min={1}
              max={366 * 1440}
              value={duration}
              onChange={(e) => minutes(e.target.value)}
            />
          </label>
        </div>
        {!offline && (
          <label className={s.field}>
            {C.cost}
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              value={cost}
              onChange={(e) => cap(e.target.value)}
            />
          </label>
        )}
        <label className={s.check}>
          <input type="checkbox" checked={saveReceipt} onChange={(e) => save(e.target.checked)} />
          {C.saveReceipt}
        </label>
        {send.isError && <ErrorState error={send.error} />}
        {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      </div>
    </Dialog>
  );
}
