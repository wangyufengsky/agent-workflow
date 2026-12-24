import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  type CollaborationDTO,
  type DelegationDTO,
  TranscriptEntryKind as Kind,
  stopDelegationOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY } from '../../copy/development.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { conversationsQuery, useAssistantHistory, useSendMessage } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import s from './collaboration.module.css';
import { collaborationsQuery, delegationsQuery, refreshCollaborations } from './collaboration.queries.ts';
import { delegationProblem, progressOf } from './collaboration-status.ts';
import { IsolatedWorktreeCard, WorkspaceModeBadge } from './collaboration-worktree.tsx';
import { locateMessage, originalSession, waitingFor } from './reading-position.ts';
import { ReplyMarkdown } from './reply-markdown.tsx';
import { ResultDetails } from './result-details.tsx';
import { DelegatedTool } from './tool-row.tsx';
import { revealConversation } from './workspace-state.ts';

type Props = { conversation: AssistantConversationDTO };
function useStop(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (delegationId?: string) => callOperation(stopDelegationOp, { id, delegationId }),
    onSuccess: () => refreshCollaborations(client, 'conversation', id),
  });
}
export function DelegationActions({
  conversation: c,
  jobs,
  showSummary,
  onSummary,
}: Props & { jobs: CollaborationDTO[]; showSummary: boolean; onSummary(): void }) {
  const stop = useStop(c.id);
  const send = useSendMessage();
  const context = useAssistantPage();
  const chats = useQuery(conversationsQuery);
  if (!jobs.length) return null;
  const parents = new Map(chats.data?.map((item) => [item.id, item.delegationParentId]));
  const active = chats.data?.some((item) => {
    if (!item.delegationActive && !item.delegationWaiting) return false;
    let parent = item.delegationParentId;
    while (parent && parent !== c.id) parent = parents.get(parent);
    return parent === c.id;
  });
  return (
    <>
      {active && (
        <Button size="sm" pending={stop.isPending} onClick={() => stop.mutate(undefined)}>
          {C.stopAll}
        </Button>
      )}
      {showSummary && jobs.some((job) => job.status !== 'running') && (
        <Button
          size="sm"
          disabled={c.busy}
          pending={send.isPending}
          onClick={() => {
            onSummary();
            send.mutate({ id: c.id, text: C.summaryText, context });
          }}
        >
          {C.summary}
        </Button>
      )}
      {stop.isError && <ErrorState error={stop.error} />}
      {send.isError && <ErrorState error={send.error} />}
    </>
  );
}

/** 子会话的过程只展示可见正文、工具用途与执行状态。原始参数和返回值不会进入详情。 */
function Evidence({ job }: { job: DelegationDTO }) {
  const { pages, entries } = useAssistantHistory(job.childId);
  if (pages.isError) return <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />;
  if (pages.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const results = new Map(entries.filter((e) => e.kind === Kind.ToolResult).map((e) => [e.data.callId, e.data.status]));
  return (
    <section aria-label={C.evidence} className="col">
      {pages.hasNextPage && (
        <Button size="sm" pending={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          {C.older}
        </Button>
      )}
      {entries.map((e) => {
        if (e.kind === Kind.Text && e.data.text !== job.result)
          return <ReplyMarkdown key={e.seq} source={e.data.text} />;
        if (e.kind !== Kind.ToolCall) return null;
        return <DelegatedTool key={e.seq} tool={e.data.tool} status={results.get(e.data.callId)} busy={!job.outcome} />;
      })}
    </section>
  );
}

export function DelegationDetail({ conversation: c, id }: Props & { id: string }) {
  const search = useSearch({ strict: false });
  const jobs = useQuery(delegationsQuery(c.id));
  const work = useQuery(collaborationsQuery(c.id));
  const chats = useQuery(conversationsQuery);
  const send = useSendMessage();
  const sendChild = useSendMessage();
  const stop = useStop(c.id);
  const context = useAssistantPage();
  const [draft, setDraft] = useTextDraft(`delegation:${id}`);
  const [childDraft, setChildDraft] = useTextDraft(`delegation-child:${id}`);
  if (jobs.isError) return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (jobs.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const job = jobs.data.items.find((item) => item.id === id);
  if (!job) return <p className="hint">{C.missing}</p>;
  const hit = search.delegation === job.childId ? search.hit : undefined;
  const summary = work.data?.items.find((item) => item.kind === 'delegation' && item.id === id);
  const child = chats.data?.find((item) => item.id === job.childId);
  const key = child && waitingFor(child);
  const problem = delegationProblem(job.outcome);
  const waiting = key ? C.waiting : !job.outcome && child?.delegationWaiting ? C.waitingForReply : undefined;
  const statusLabel =
    waiting ?? (summary ? progressOf(summary, child) : job.outcome ? C.state[job.outcome] : C.state.running);
  const statusTone = waiting
    ? 'waiting'
    : !job.outcome || job.outcome === AssistantTurnStatus.Running
      ? 'running'
      : job.outcome === AssistantTurnStatus.Completed
        ? 'completed'
        : job.outcome === AssistantTurnStatus.Aborted
          ? 'stopped'
          : 'failed';
  return (
    <div className={s.detail}>
      <section className={s.detailHero}>
        <div className={s.detailHeroTop}>
          <span className={s.symbol} data-kind="delegation" aria-hidden="true">
            <Icon name="team" size="lg" />
          </span>
          <div className={s.detailHeroInfo}>
            <div className={s.titleRow}>
              <strong className={s.detailAgent}>{job.agent}</strong>
              <span className={s.roleBadge}>{DEVELOPMENT_COPY.roles[job.role]}</span>
              <WorkspaceModeBadge job={job} />
            </div>
            <span className={s.detailSub}>{C.nestedChild}</span>
          </div>
          <span className={s.statusPill} data-tone={statusTone}>
            {statusTone === 'running' && <span className={s.chipDot} aria-hidden="true" />}
            {statusLabel}
          </span>
        </div>
        <div className={s.detailActions}>
          <Link
            className={s.detailLink}
            to={ROUTES.home}
            search={originalSession(c)}
            onClick={(e) => {
              revealConversation(c.id, e.currentTarget);
              if (summary?.seq) locateMessage(c.id, String(summary.seq));
            }}
          >
            <Icon name="chevLeft" size="sm" />
            {TRANSFER_COPY.source}
          </Link>
          {job.removed ? (
            <span className="hint">{C.unavailable}</span>
          ) : (
            <>
              <Link
                className={s.detailLink}
                to={ROUTES.home}
                search={{ conversation: job.childId, original: true, hit }}
              >
                <Icon name="external" size="sm" />
                {C.open}
              </Link>
              {key && (
                <Link
                  className={s.detailLink}
                  data-tone="waiting"
                  to={ROUTES.home}
                  search={{ conversation: job.childId, original: true }}
                  onClick={() => locateMessage(job.childId, key)}
                >
                  <Icon name="alert" size="sm" />
                  {C.process}
                </Link>
              )}
            </>
          )}
          {!job.outcome && (
            <Button size="sm" pending={stop.isPending} onClick={() => stop.mutate(job.id)}>
              {C.stop}
            </Button>
          )}
        </div>
        {stop.isError && <ErrorState error={stop.error} />}
      </section>

      <section className={s.detailCard} aria-label={C.goal}>
        <h3 className={s.cardLabel}>{C.goal}</h3>
        <p className={s.detailGoal}>{job.goal}</p>
      </section>

      {job.isolated && !job.removed && <IsolatedWorktreeCard key={job.id} conversation={c} job={job} child={child} />}

      {problem && (
        <div className={s.detailAlert} role="alert">
          <Icon name="alert" size="sm" />
          <p>{problem}</p>
        </div>
      )}

      {job.result && (
        <section className={s.detailResult} aria-label={C.result}>
          <h3 className={s.cardLabel}>{C.result}</h3>
          <ReplyMarkdown source={job.result} />
        </section>
      )}

      {!job.removed && child && (
        <form
          className={s.replyCard}
          onSubmit={(e) => {
            e.preventDefault();
            if (!childDraft.trim() || child.busy || sendChild.isPending) return;
            sendChild.mutate(
              { id: job.childId, text: childDraft.trim(), context },
              { onSuccess: () => setChildDraft('') },
            );
          }}
        >
          <label className="field">
            <span className={s.cardLabel}>{C.replyChildLabel}</span>
            <textarea
              className="textarea"
              rows={2}
              placeholder={C.replyChildPlaceholder}
              value={childDraft}
              onChange={(e) => setChildDraft(e.target.value)}
            />
          </label>
          <div className={s.formFooter}>
            <Button type="submit" size="sm" pending={sendChild.isPending} disabled={!childDraft.trim() || child.busy}>
              {C.sendToChild}
            </Button>
          </div>
          {sendChild.isError && <ErrorState error={sendChild.error} />}
        </form>
      )}

      <ResultDetails label={C.evidence}>
        <div className={s.detailEvidenceMeta}>
          <div>
            <span className={s.cardLabel}>{C.expected}</span>
            <p>{job.expected}</p>
          </div>
          <code className={s.detailDir}>{job.directory}</code>
        </div>
        {!job.removed && <Evidence job={job} />}
      </ResultDetails>

      <form
        className={s.noteCard}
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim() || c.busy || send.isPending) return;
          send.mutate(
            { id: c.id, context, delegationId: job.id, text: C.noteText(job.goal, draft.trim()) },
            { onSuccess: () => setDraft('') },
          );
        }}
      >
        <label className="field">
          <span className={s.cardLabel}>{C.note}</span>
          <textarea className="textarea" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
        </label>
        <div className={s.formFooter}>
          <Button type="submit" pending={send.isPending} disabled={!draft.trim() || c.busy}>
            {C.sendNote}
          </Button>
        </div>
        {send.isError && <ErrorState error={send.error} />}
      </form>
    </div>
  );
}
