import { RuleAction as A, type RuleSpec, type SessionRuleDTO, SessionRuleStatus as Status } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { RULES_COPY as C, ruleSummary } from '../../copy/session-rules.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import s from './continuity.module.css';
import { useApproveRule, useRuleAction } from './continuity.queries.ts';
import { ruleDraft, toRule } from './rule-draft.ts';
import { RuleFields } from './rule-fields.tsx';
import { RuleHistory } from './rule-history.tsx';

type Props = {
  owner: string;
  ownerTitle: string;
  projectId: string | null | undefined;
  fromList?: boolean;
  rule?: SessionRuleDTO | undefined;
  proposal?: { id: string; spec: RuleSpec } | undefined;
  close: () => void;
};
export function RuleEditor({ owner, ownerTitle, projectId, fromList, rule, proposal, close }: Props) {
  const projects = useQuery(projectsQuery);
  const project = projectId
    ? (projects.data?.find((p) => p.id === projectId)?.name ?? projectId.slice(0, 8))
    : C.withoutProject;
  const destination = fromList ? C.back : C.owner;
  const description =
    projectId === undefined
      ? [destination, ownerTitle, C.unknownProject]
      : [destination, project, ownerTitle, projectId ? C.editorHelp : C.clockHelp];
  const [original, baseline] = useState(() => ({
    draft: ruleDraft(proposal?.spec ?? rule?.spec),
    revision: rule?.revision,
  }));
  const [draft, change] = useState(original.draft);
  const [history, records] = useState(rule?.status === Status.Ended);
  const [confirm, ask] = useState<typeof A.Delete | typeof A.Stop>();
  const action = useRuleAction(),
    approve = useApproveRule(owner);
  const ended = rule?.status === Status.Ended || rule?.status === Status.Deleted;
  const active = rule?.status === Status.Active;
  const dirty = JSON.stringify(draft) !== JSON.stringify(original.draft);
  const stale = rule?.revision !== original.revision;
  const spec = toRule(draft, Date.now());
  const pending = action.isPending || approve.isPending;
  const label = proposal ? C.proposal : rule ? C.edit : C.create;
  const submit = (type: A) => {
    if (proposal && spec) {
      approve.mutate({ id: proposal.id, ruleSpec: spec }, { onSuccess: close });
      return;
    }
    action.mutate(
      {
        id: owner,
        action: type,
        ruleId: rule?.id,
        revision: original.revision,
        ...(type === A.Edit || type === A.Create ? { spec } : {}),
        ...(type === A.Stop ? { runId: rule?.openRun?.id } : {}),
      },
      {
        onSuccess: () => {
          ask(undefined);
          if (type === A.Run || type === A.Stop) records(true);
          else close();
        },
      },
    );
  };
  return (
    <Dialog
      scrollBody
      open
      title={label}
      description={description.join(' · ')}
      onOpenChange={(v) => {
        if (!v && !pending) close();
      }}
      footer={
        <div className={s.actions}>
          {rule && !ended && (
            <Button disabled={pending || stale} onClick={() => submit(active ? A.Pause : A.Resume)}>
              {active ? C.pause : C.resume}
            </Button>
          )}
          <Button disabled={pending} onClick={close}>
            {ended ? COMMON_COPY.close : COMMON_COPY.cancel}
          </Button>
          {!ended && (
            <Button
              variant="primary"
              pending={pending}
              disabled={stale || !spec || (!!rule && !dirty)}
              onClick={() => {
                if (!stale) submit(rule ? A.Edit : A.Create);
              }}
            >
              {proposal ? C.approve : rule ? COMMON_COPY.save : C.createAction}
            </Button>
          )}
        </div>
      }
    >
      <div className={s.stack}>
        {rule && (
          <div className={s.note}>
            <strong>{ruleSummary(rule)}</strong> · {C.changes(rule.used, rule.spec.maxRuns)}
            {rule.openRun && (
              <Button size="sm" disabled={pending} onClick={() => ask(A.Stop)}>
                {C.stop}
              </Button>
            )}
          </div>
        )}
        {stale && rule && (
          <div role="alert" className={s.warn}>
            {C.stale}
            <Button
              icon="refresh"
              size="sm"
              onClick={() => {
                baseline({ draft: ruleDraft(rule.spec), revision: rule.revision });
                if (!dirty) change(ruleDraft(rule.spec));
                action.reset();
              }}
            >
              {C.refresh}
            </Button>
          </div>
        )}
        {rule && (
          <div className={s.wrap}>
            <Button size="sm" icon="clock" aria-expanded={history} onClick={() => records(!history)}>
              {C.runHistory}
            </Button>
            {!ended && (
              <Button size="sm" icon="play" disabled={pending || stale || !!rule.openRun} onClick={() => submit(A.Run)}>
                {C.manual}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={pending || stale} onClick={() => ask(A.Delete)}>
              {C.remove}
            </Button>
          </div>
        )}
        {action.isError && !confirm && <ErrorState error={action.error} />}
        {approve.isError && <ErrorState error={approve.error} />}
        {rule && history && <RuleHistory rule={rule} />}
        {ended && rule ? (
          <p className={s.text}>{rule.spec.instruction}</p>
        ) : (
          <>
            {rule && (
              <p className={s.quiet}>
                {active ? C.pauseNotice : C.resumeHint} {dirty ? C.edited : C.manualHint}
              </p>
            )}
            <RuleFields
              draft={draft}
              update={change}
              zone={rule?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
            />
            {!spec && !!draft.title.trim() && !!draft.instruction.trim() && (
              <p role="alert" className={s.warn}>
                {draft.at || draft.end ? C.noTime : C.invalid}
              </p>
            )}
          </>
        )}
      </div>
      {confirm && (
        <Dialog
          open
          title={confirm === A.Stop ? C.stop : C.remove}
          description={confirm === A.Stop ? C.stopBody : C.deleteBody}
          onOpenChange={() => ask(undefined)}
          footer={
            <>
              <Button onClick={() => ask(undefined)}>{COMMON_COPY.cancel}</Button>
              <Button variant="danger" pending={action.isPending} onClick={() => submit(confirm)}>
                {confirm === A.Stop ? C.stop : C.remove}
              </Button>
            </>
          }
        >
          {action.isError && <ErrorState error={action.error} />}
        </Dialog>
      )}
    </Dialog>
  );
}
