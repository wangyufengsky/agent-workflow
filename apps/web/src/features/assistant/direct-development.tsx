import { type DevelopmentProposal, DevelopmentWorkspaceKind } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ENTITY_COPY as E } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DIRECT_COPY as C, DEVELOPMENT_COPY } from '../../copy/development.ts';
import cards from './cards.module.css';
import { QuoteButton } from './conversation-references.tsx';
import s from './development.module.css';
import { useDelivery } from './development-delivery.tsx';
import { useAsk } from './use-ask.ts';
import { changesQuery, type DevelopmentConversation } from './workspace-state.ts';

export function ProposalSummary({ plan }: { plan: DevelopmentProposal }) {
  const isolated = plan.kind === DevelopmentWorkspaceKind.Isolated;
  const branch = plan.branch ?? (isolated ? C.automatic : (plan.currentBranch ?? DEVELOPMENT_COPY.detached));
  return (
    <section className={`${cards.card} ${cards.proposal}`} aria-label={E.proposal}>
      <div className={cards.cardHead}>
        <Icon name={isolated ? 'branch' : 'folder'} />
        <strong className={cards.cardTitle}>{E.proposal}</strong>
        <span className={cards.chip}>{isolated ? C.isolated : C.current}</span>
        <QuoteButton
          citation={{
            kind: 'card',
            text: [
              E.proposal,
              plan.projectName,
              isolated ? C.isolated : C.current,
              branch,
              C.options[plan.delivery.mode],
              'target' in plan.delivery && plan.delivery.target,
            ]
              .filter(Boolean)
              .join(' · '),
          }}
        />
      </div>
      <dl>
        <dt>{DEVELOPMENT_COPY.project}</dt>
        <dd>{plan.projectName}</dd>
        <dt>{E.branch}</dt>
        <dd>
          <code>{branch}</code>
        </dd>
        <dt>{E.delivery}</dt>
        <dd>
          {C.options[plan.delivery.mode]}
          {'target' in plan.delivery && <code> {plan.delivery.target}</code>}
        </dd>
      </dl>
    </section>
  );
}

export function CommitDialog({
  conversation,
  paths,
  close,
}: {
  conversation: DevelopmentConversation;
  paths: string[];
  close: () => void;
}) {
  const chat = useAsk(conversation);
  const text = C.commitRequest(paths);
  const status = useQuery({ ...changesQuery(conversation), refetchOnMount: 'always' });
  const branch = status.data?.branch ?? null;
  const delivery = useDelivery(
    conversation.workspace,
    status.isError || status.isFetching ? undefined : status.data,
    'commit',
  );
  return (
    <Dialog
      open
      title={C.commit}
      onOpenChange={close}
      footer={
        <>
          <Button onClick={close}>{COMMON_COPY.cancel}</Button>
          <Button
            variant="primary"
            disabled={!delivery.request || conversation.busy || chat.isPending}
            onClick={() => {
              if (delivery.request) chat.ask(text, { onAccepted: close, delivery: delivery.request });
            }}
          >
            {C.commit}
          </Button>
        </>
      }
    >
      <div className={s.content}>
        <pre className={s.files}>{text}</pre>
        <code>{conversation.workspace.directory}</code>
        {status.isError && <ErrorState error={status.error} onRetry={() => void status.refetch()} />}
        {status.data && (
          <strong>
            {branch ?? DEVELOPMENT_COPY.detached} · {DEVELOPMENT_COPY.dirty(status.data.files.length)}
          </strong>
        )}
        {delivery.fields}
        {chat.error && <ErrorState error={chat.error} />}
      </div>
    </Dialog>
  );
}
