import {
  type AssistantConfirmationDTO,
  AssistantConfirmationStatus,
  changeSessionRuleOp,
  checkCondition,
  previewCheck,
  proposeSessionContactOp,
  replySessionOp,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C, MESSAGE_LABEL } from '../../copy/continuity.ts';
import { describeRule, RULES_COPY as R } from '../../copy/session-rules.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { accessQuery } from './continuity.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { ContactForm } from './exchange-contact.tsx';
import { useRuleClock } from './rule-clock.ts';
import { localDate } from './rule-draft.ts';
import { RuleEditor } from './rule-editor.tsx';

export function useSchedulePreview(c: AssistantConfirmationDTO) {
  const schedule =
    c.operationId === changeSessionRuleOp.id && c.status === AssistantConfirmationStatus.Pending
      ? changeSessionRuleOp.input.parse(c.input)
      : undefined;
  const ruleId = schedule?.ruleId;
  const target = ruleId ? { id: c.conversationId, ruleId } : undefined;
  const enabled = !!schedule;
  const { now, zone, query } = useRuleClock(enabled, target);
  const item = target && query.isSuccess ? query.data.item : undefined;
  const stale =
    !!target &&
    (item?.id !== ruleId ||
      item?.revision !== schedule?.revision ||
      (schedule?.action === 'resume' && item?.status !== 'paused'));
  const spec = schedule?.spec ?? (schedule?.action === 'resume' ? item?.spec : undefined);
  const preview = spec && zone ? previewCheck(spec.frequency, now, zone, spec.endAt) : undefined;
  const unsupported = spec && checkCondition(spec.check?.kind ?? spec.local, spec.stopWhen) === 'unsupported';
  const blocked =
    enabled &&
    (!zone ||
      query.isError ||
      stale ||
      (!!target && query.isFetching) ||
      !!unsupported ||
      !!preview?.conflict ||
      (preview !== undefined && preview.first <= now));
  return {
    item,
    stale: stale && query.isSuccess,
    zone: spec ? zone : undefined,
    first: preview?.first,
    blocked,
    loading: enabled && query.isPending,
    error: enabled && query.isError ? query.error : undefined,
    timing: preview?.conflict ? R.endConflict : preview && preview.first <= now ? R.noTime : undefined,
    unsupported,
    refresh: () => {
      if (enabled) void query.refetch();
    },
  };
}
type Props = { confirmation: AssistantConfirmationDTO; preview?: ReturnType<typeof useSchedulePreview> | undefined };
export function isContinuity(c: AssistantConfirmationDTO) {
  return (
    c.operationId === changeSessionRuleOp.id ||
    c.operationId === proposeSessionContactOp.id ||
    c.operationId === replySessionOp.id
  );
}
export function needsDestination(c: AssistantConfirmationDTO) {
  return c.operationId === proposeSessionContactOp.id && !c.input.grantId;
}

export function canReviewFailedContact(c: AssistantConfirmationDTO) {
  return (
    needsDestination(c) &&
    c.status === AssistantConfirmationStatus.Confirmed &&
    c.result?.ok === false &&
    !!c.input.approved
  );
}

export function ContinuityProposal({ confirmation: c, preview }: Props) {
  const { data: chats } = useQuery(conversationsQuery);
  const [editing, edit] = useState(false);
  const chat = chats?.find((x) => x.id === c.conversationId);
  const from = chat ? titleOf(chat) : c.conversationId.slice(0, 8);
  const pending = c.status === AssistantConfirmationStatus.Pending;
  if (c.operationId === replySessionOp.id) {
    const reply = replySessionOp.input.parse(c.input);
    return (
      <div className={s.stack}>
        <strong>
          {from} · {MESSAGE_LABEL[reply.kind]}
        </strong>
        <p className={s.text}>{reply.text}</p>
        {reply.unverified && (
          <p>
            {C.unverified} · {reply.unverified}
          </p>
        )}
      </div>
    );
  }
  if (c.operationId === changeSessionRuleOp.id)
    return <ScheduleProposal confirmation={c} preview={preview} from={from} projectId={chat?.projectId} />;
  const plan = proposeSessionContactOp.input.parse(c.input);
  const selection = plan.approved ?? plan.selection;
  const content = plan.approved ?? plan;
  const failed = canReviewFailedContact(c);
  return (
    <div className={s.stack}>
      <ContactRoute confirmation={c} from={from} />
      <strong>
        {content.notice ? C.notice : C.first} · {content.goal}
      </strong>
      {!content.notice && (
        <p className={s.text}>
          {C.expected} · {content.expected}
        </p>
      )}
      {content.material && (
        <p className={s.text}>
          {C.material} · {content.material}
        </p>
      )}
      {!selection && !plan.grantId && <p className={s.warn}>{C.ambiguous}</p>}
      <p className={s.quiet}>{C.approveDetails}</p>
      {((pending && needsDestination(c)) || failed) && (
        <Button size="sm" onClick={() => edit(true)}>
          {failed ? C.retryContact : C.review}
        </Button>
      )}
      {(pending || failed) && editing && <ContactForm proposal={c} id={c.conversationId} onClose={() => edit(false)} />}
    </div>
  );
}
function ContactRoute({ confirmation: c, from }: Props & { from: string }) {
  const plan = proposeSessionContactOp.input.parse(c.input);
  const { data: chats } = useQuery(conversationsQuery);
  const { data: projects } = useQuery(projectsQuery);
  const { data: grants } = useQuery({ ...accessQuery(c.conversationId), enabled: !!plan.grantId });
  const grant = grants?.find((g) => g.id === plan.grantId);
  const selection = plan.approved ?? plan.selection ?? grant;
  const target = chats?.find((x) => x.id === selection?.targetId);
  const project = projects?.find((p) => p.id === selection?.projectId);
  const name = project ? [project.name, project.id.slice(0, 8)].join(' · ') : plan.project;
  const title = target ? [titleOf(target), target.id.slice(0, 8)].join(' · ') : (plan.target ?? plan.title ?? C.new);
  const scope = plan.approved ?? grant;
  return (
    <div className={s.note}>
      <strong>{C.route(from, name, title)}</strong>
      {scope && (
        <p>
          {[
            ...(scope.returnDirectories?.length ? [C.directories(scope.returnDirectories)] : []),
            ...(scope.returnPaths ?? []),
            ...(scope.returnHistory ?? []).map(C.messageSeq),
          ].join(' · ') || C.noAttachment}
        </p>
      )}
      {grant && !grant.available && <p className={s.warn}>{C.unavailable}</p>}
    </div>
  );
}
function ScheduleProposal({
  confirmation: c,
  preview,
  from,
  projectId,
}: Props & { from: string; projectId: string | null | undefined }) {
  const [editing, edit] = useState(false);
  const { action, spec, ruleId, revision } = changeSessionRuleOp.input.parse(c.input);
  const item = preview?.item;
  const details = spec ?? item?.spec;
  return (
    <div className={s.stack}>
      <strong>
        {from} · {R.action[action]}
      </strong>
      {ruleId && <p>{R.ruleId(ruleId, revision)}</p>}
      {preview?.error && <ErrorState error={preview.error} onRetry={preview.refresh} />}
      {preview?.stale && (
        <p role="alert" className={s.warn}>
          {R.outdated} {item && R.ruleId(item.id, item.revision)}
        </p>
      )}
      {preview?.loading && <p className={s.quiet}>{R.loadingTime}</p>}
      {preview?.timing && <p className={s.warn}>{preview.timing}</p>}
      {details && (
        <>
          <strong>
            {details.title} · {describeRule(details.frequency)}
          </strong>
          <p className={s.text}>{details.instruction}</p>
          {preview?.zone && (
            <p className={s.text}>
              {R.zone(preview.zone)}
              {preview.first &&
                Number.isFinite(preview.first) &&
                ' · ' +
                  (action === 'resume' ? R.resumedFirst : R.draftFirst) +
                  ' ' +
                  localDate(preview.first, preview.zone).replace('T', ' ')}
            </p>
          )}
          {details.check ? (
            <div className={s.note}>
              <strong>
                {R.targetKinds[details.check.kind]} · {details.check.id}
              </strong>
              {details.check.kind !== 'task' && <p className={s.text}>{details.check.url}</p>}
              <p>{details.check.kind === 'task' ? R.taskHelp : R.checkHelp}</p>
              {details.check.kind === 'build' && <p>{R.buildHelp}</p>}
            </div>
          ) : (
            <p className={s.quiet}>
              {details.local ? R.targetKinds[details.local] : projectId ? R.editorHelp : R.clockHelp}
            </p>
          )}
          {!details.check && !details.local && <p className={s.warn}>{R.unbound}</p>}
          {preview?.unsupported && <p className={s.warn}>{R.conditionUnsupported}</p>}
          {details.stopWhen && (
            <p className={s.text}>
              {R.stopWhen} ·{' '}
              {details.local === 'git' && (details.stopWhen === 'clean' || details.stopWhen === 'dirty')
                ? R.gitConditions[details.stopWhen]
                : details.stopWhen}
            </p>
          )}
          {details.maxRuns && (
            <p>
              {R.limit} · {details.maxRuns}
            </p>
          )}
          {details.endAt && (
            <p>
              {R.until} · {R.atTime(details.endAt)}
            </p>
          )}
          {details.changesOnly && <p>{R.notify}</p>}
        </>
      )}
      <p className={s.quiet}>
        {action === 'delete'
          ? R.deleteBody
          : action === 'pause'
            ? R.pauseNotice
            : action === 'resume'
              ? R.resumeHint
              : R.offline}
      </p>
      {spec && c.status === AssistantConfirmationStatus.Pending && (
        <Button size="sm" onClick={() => edit(true)}>
          {R.review}
        </Button>
      )}
      {editing && spec && (
        <RuleEditor
          owner={c.conversationId}
          ownerTitle={from}
          projectId={item ? item.projectId : projectId}
          proposal={{ id: c.id, spec }}
          close={() => edit(false)}
        />
      )}
    </div>
  );
}
