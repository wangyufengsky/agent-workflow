import {
  ASSISTANT_DELEGATION_BATCH_MAX,
  type AssistantConversationDTO,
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
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY } from '../../copy/development.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { conversationsQuery, useAssistantHistory, useSendMessage } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { collaborationsQuery, delegationsQuery, refreshCollaborations } from './collaboration.queries.ts';
import { delegationProblem, progressOf } from './collaboration-status.ts';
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
  const ended = jobs.filter((job) => job.status !== 'running');
  const delegationSummaryIds = ended.slice(0, ASSISTANT_DELEGATION_BATCH_MAX).map((job) => job.id);
  const limited = ended.length > delegationSummaryIds.length;
  const parents = new Map(chats.data?.map((item) => [item.id, item.delegationParentId]));
  const active = chats.data?.some((item) => {
    if (!item.delegationActive) return false;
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
      {showSummary && ended.length > 0 && (
        <Button
          size="sm"
          disabled={c.busy}
          pending={send.isPending}
          onClick={() => {
            onSummary();
            send.mutate({ id: c.id, text: C.summaryText, context, delegationSummaryIds });
          }}
        >
          {limited ? C.summaryLatest(delegationSummaryIds.length) : C.summary}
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
  const stop = useStop(c.id);
  const context = useAssistantPage();
  const [draft, setDraft] = useTextDraft('delegation:' + id);
  if (jobs.isError) return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (jobs.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const job = jobs.data.items.find((item) => item.id === id);
  if (!job) return <p className="hint">{C.missing}</p>;
  const hit = search.delegation === job.childId ? search.hit : undefined;
  const summary = work.data?.items.find((item) => item.kind === 'delegation' && item.id === id);
  const child = chats.data?.find((item) => item.id === job.childId);
  const key = child && waitingFor(child);
  const problem = delegationProblem(job.outcome);
  return (
    <>
      <div className="row wrap">
        <strong className="grow">
          {job.agent} · {DEVELOPMENT_COPY.roles[job.role]}
        </strong>
        {key ? C.waiting : summary ? progressOf(summary) : job.outcome ? C.state[job.outcome] : C.state.running}
      </div>
      <div>
        {C.goal} · {job.goal}
      </div>
      {problem && <p>{problem}</p>}
      {job.result && (
        <section aria-label={C.result}>
          <h3 className="sec-t">{C.result}</h3>
          <ReplyMarkdown source={job.result} />
        </section>
      )}
      <div className="row wrap">
        <Link
          to={ROUTES.home}
          search={originalSession(c)}
          onClick={(e) => {
            revealConversation(c.id, e.currentTarget);
            if (summary?.seq) locateMessage(c.id, String(summary.seq));
          }}
        >
          {TRANSFER_COPY.source}
        </Link>
        {job.removed ? (
          <span>{C.unavailable}</span>
        ) : (
          <>
            <Link to={ROUTES.home} search={{ conversation: job.childId, original: true, hit }}>
              {C.open}
            </Link>
            {key && (
              <Link
                to={ROUTES.home}
                search={{ conversation: job.childId, original: true }}
                onClick={() => locateMessage(job.childId, key)}
              >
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
        {stop.isError && <ErrorState error={stop.error} />}
      </div>
      <ResultDetails label={C.evidence}>
        <div>
          {C.expected} · {job.expected}
        </div>
        <span className="hint">{job.directory}</span>
        {!job.removed && <Evidence job={job} />}
      </ResultDetails>
      <form
        className="col"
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
          <span>{C.note}</span>
          <textarea className="textarea" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
        </label>
        <Button type="submit" pending={send.isPending} disabled={!draft.trim() || c.busy}>
          {C.sendNote}
        </Button>
        {send.isError && <ErrorState error={send.error} />}
      </form>
    </>
  );
}
