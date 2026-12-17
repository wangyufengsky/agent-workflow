import { checkTargetSchema } from '@aw/shared';
import { RULES_COPY as C } from '../../copy/session-rules.ts';
import s from './continuity.module.css';
import { type CheckDraft, isLocal, targetValue } from './rule-draft.ts';

export function CheckFields({
  draft,
  update,
  required = false,
  hasProject = false,
}: {
  draft: CheckDraft;
  update: (changes: Partial<CheckDraft>) => void;
  required?: boolean;
  hasProject?: boolean;
}) {
  const { targetKind, targetId, targetAddress } = draft;
  const unbound = targetKind === 'none';
  const target = targetValue(draft);
  const valid = !target || checkTargetSchema.safeParse(target).success;
  return (
    <>
      <label className={s.field}>
        {C.target}
        <select
          className="select"
          value={targetKind}
          aria-describedby={unbound ? 'rule-unbound' : undefined}
          onChange={(e) => {
            const targetKind = e.target.value;
            if (
              isLocal(targetKind) ||
              targetKind === 'none' ||
              targetKind === 'task' ||
              targetKind === 'build' ||
              targetKind === 'service'
            )
              update({ targetKind, targetId: '', targetAddress: '' });
          }}
        >
          {Object.entries(C.targetKinds)
            .filter(([key]) =>
              required ? key !== 'none' && !isLocal(key) : hasProject || (key !== 'git' && key !== 'recent'),
            )
            .map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
        </select>
      </label>
      {unbound && (
        <small className={s.warn} role="status" id="rule-unbound">
          {C.unbound}
        </small>
      )}
      {target && (
        <>
          <label className={s.field}>
            {C.checkId}
            <input
              className="input"
              maxLength={120}
              value={targetId}
              onChange={(e) => update({ targetId: e.target.value })}
            />
          </label>
          {targetKind !== 'task' && (
            <label className={s.field}>
              {C.address}
              <input
                className="input"
                type="url"
                autoComplete="off"
                maxLength={1024}
                value={targetAddress}
                onChange={(e) => update({ targetAddress: e.target.value })}
              />
            </label>
          )}
          <p className={s.quiet}>
            {targetKind === 'task' ? C.taskHelp : C.checkHelp} {targetKind === 'build' && C.buildHelp}
          </p>
          {!valid && (targetAddress || targetId) && <p className={s.warn}>{C.targetNeeded}</p>}
        </>
      )}
    </>
  );
}
