import {
  RuleAction as A,
  type RuleSpec,
  RuleRunStatus as Run,
  type SessionRuleDTO,
  SessionRuleStatus as Status,
} from '@aw/shared';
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
import { useRuleClock } from './rule-clock.ts';
import { localDate, localTime, previewDraft, ruleDraft } from './rule-draft.ts';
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
export function RuleEditor(props: Props) {
  const [trigger] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const { query, now, zone } = useRuleClock();
  if (!zone)
    return (
      <Dialog title={C.title} open returnFocus={trigger} onOpenChange={props.close}>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <p>{C.loadingTime}</p>
        )}
      </Dialog>
    );
  return <Editor {...props} trigger={trigger} now={now} zone={zone} unavailable={query.isError} />;
}
function Editor({
  owner,
  ownerTitle,
  projectId,
  fromList,
  rule,
  proposal,
  close,
  zone,
  now,
  unavailable,
  trigger,
}: Props & { trigger: HTMLElement | null; zone: string; now: number; unavailable: boolean }) {
  const [confirmedZone, confirmZone] = useState(zone);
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
    draft: ruleDraft(proposal?.spec ?? rule?.spec ?? undefined, zone),
    revision: rule?.revision,
  }));
  const [draft, change] = useState(original.draft);
  const [history, records] = useState(rule?.status === Status.Ended);
  const [confirm, ask] = useState<typeof A.Delete | typeof A.Stop>();
  const action = useRuleAction(),
    approve = useApproveRule(owner);
  const ended = rule?.status === Status.Ended || rule?.status === Status.Deleted;
  const active = rule?.status === Status.Active;
  const retry =
    rule?.status === Status.Paused &&
    rule.latest &&
    !rule.latest.issue &&
    [Run.Failed, Run.Blocked, Run.Interrupted].some((s) => s === rule.latest?.status) &&
    JSON.stringify(rule.spec) === JSON.stringify(rule.latest.spec)
      ? rule.latest.id
      : undefined;
  const dirty = JSON.stringify(draft) !== JSON.stringify(original.draft);
  const stale = rule?.revision !== original.revision;
  const preview = previewDraft(draft, now, zone);
  const spec = confirmedZone === zone && !unavailable ? preview?.spec : undefined;
  const endError =
    draft.end && !Number.isFinite(localTime(draft.end, zone))
      ? C.invalidEnd
      : preview?.conflict
        ? C.endConflict
        : undefined;
  const wall = (ms: number) => localDate(ms, zone).replace('T', ' ');
  const pending = action.isPending || approve.isPending;
  const label = proposal ? C.proposal : rule ? C.edit : C.create;
  const submit = (type: A) => {
    if (proposal && spec) {
      approve.mutate({ id: proposal.id, ruleSpec: spec, expectedZone: zone }, { onSuccess: close });
      return;
    }
    action.mutate(
      {
        id: owner,
        action: type,
        ruleId: rule?.id,
        revision: original.revision,
        ...(type === A.Edit || type === A.Create ? { spec, expectedZone: zone } : {}),
        ...(type === A.Run && retry ? { runId: retry } : {}),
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
      returnFocus={trigger}
      scrollBody
      open
      title={label}
      description={description.join(' · ')}
      onOpenChange={(v) => {
        if (!v && !pending) close();
      }}
      footer={
        <div className={s.actions}>
          {rule && !rule.issue && !ended && (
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
            <strong>{ruleSummary(rule)}</strong> · {C.changes(rule.used, rule.spec?.maxRuns)}
            {rule.issue && (
              <p className={s.warn} role="alert">
                {C.repairHelp}
              </p>
            )}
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
                baseline({ draft: ruleDraft(rule.spec ?? undefined, zone), revision: rule.revision });
                if (!dirty) change(ruleDraft(rule.spec ?? undefined, zone));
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
            {!ended && !rule.issue && (
              <Button size="sm" icon="play" disabled={pending || stale || !!rule.openRun} onClick={() => submit(A.Run)}>
                {retry ? C.retry : C.manual}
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
          <p className={s.text}>{rule.spec?.instruction}</p>
        ) : (
          <>
            {rule && (
              <p className={s.quiet}>
                {active ? C.pauseNotice : C.resumeHint} {dirty ? C.edited : retry ? C.retryHint : C.manualHint}
              </p>
            )}
            <RuleFields
              hasProject={!!projectId}
              draft={draft}
              update={change}
              zone={zone}
              first={preview ? wall(preview.first) : undefined}
              next={preview?.next && preview.spec?.maxRuns !== 1 ? wall(preview.next) : undefined}
              endError={endError}
            />
            {unavailable && <p role="alert">{C.loadingTime}</p>}
            {confirmedZone !== zone && (
              <div role="alert" className={s.warn}>
                {C.zoneChanged}
                <Button
                  size="sm"
                  onClick={() => {
                    confirmZone(zone);
                    approve.reset();
                    action.reset();
                  }}
                >
                  {C.applyZone}
                </Button>
              </div>
            )}
            {!preview?.spec &&
              preview?.validCondition !== false &&
              !endError &&
              !!draft.title.trim() &&
              !!draft.instruction.trim() && (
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
