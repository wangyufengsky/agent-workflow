import {
  type AssistantConfirmationDTO,
  AssistantConfirmationStatus,
  changeSessionRuleOp,
  proposeSessionContactOp,
  replySessionOp,
} from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { EXCHANGE_COPY as C, MESSAGE_LABEL } from '../../copy/continuity.ts';
import { describeRule, RULES_COPY as R } from '../../copy/session-rules.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { accessQuery, rulesQuery } from './continuity.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { ContactForm } from './exchange-contact.tsx';
import { RuleEditor } from './rule-editor.tsx';

type Props = { confirmation: AssistantConfirmationDTO };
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

export function ContinuityProposal({ confirmation: c }: Props) {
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
    return <ScheduleProposal confirmation={c} from={from} projectId={chat?.projectId} />;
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
  from,
  projectId,
}: Props & { from: string; projectId: string | null | undefined }) {
  const [editing, edit] = useState(false);
  const { action, spec, ruleId, revision } = changeSessionRuleOp.input.parse(c.input);
  const { data } = useInfiniteQuery({ ...rulesQuery(c.conversationId), enabled: !!ruleId });
  const item = data?.pages.flatMap((p) => p.items).find((x) => x.id === ruleId);
  const details = spec ?? item?.spec;
  return (
    <div className={s.stack}>
      <strong>
        {from} · {R.action[action]}
      </strong>
      {ruleId && <p>{R.ruleId(ruleId, revision)}</p>}
      {details && (
        <>
          <strong>
            {details.title} · {describeRule(details.frequency)}
          </strong>
          <p className={s.text}>{details.instruction}</p>
          {details.stopWhen && (
            <p className={s.text}>
              {R.stopWhen} · {details.stopWhen}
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
