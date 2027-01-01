import {
  type AssistantConfirmationDTO,
  type AssistantConversationDTO,
  AssistantToolName,
  AssistantTurnStatus,
  type CollaborationDTO,
  type ConditionWaitDTO,
  DevelopmentRole,
  EntityKind,
  MCP_ASSISTANT_TOOL_PREFIX,
  needsConfirmationOutputSchema,
  PermissionDecision,
  readDevelopmentProposal,
  type SessionMessageDTO,
  SKILL_PERMISSION,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CatchBoundary, type ErrorComponentProps } from '@tanstack/react-router';
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C, CONFIRMATION_COPY as CONFIRM, ENTITY_COPY } from '../../copy/assistant.ts';
import { ASSISTANT_CONTINUATION_COPY } from '../../copy/assistant-continuation.ts';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { ATTEMPT_COPY, STREAM_COPY, TRANSCRIPT_SYSTEM_LABEL } from '../../copy/attempts.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { SentAttachments } from '../attachments/sent-attachments.tsx';
import { Character } from '../companion/character.tsx';
import { UsedSkills } from '../skills/used-skills.tsx';
import { CommandGroup, commandGroups } from '../ssh/command-step.tsx';
import { LatestButton } from '../stream/latest-button.tsx';
import { thinkingSeconds } from '../stream/stream-items.ts';
import { ThinkingBlock } from '../stream/thinking-block.tsx';
import { useStickToBottom } from '../stream/use-stick-to-bottom.ts';
import styles from './assistant.module.css';
import {
  confirmationsQuery,
  conversationsQuery,
  conversationTranscript,
  useAssistantHistory,
  useReplyAssistantPermission,
} from './assistant.queries.ts';
import { AssistantWelcome } from './assistant-welcome.tsx';
import cards from './cards.module.css';
import { ChartCard } from './chart-card.tsx';
import { collaborationsQuery } from './collaboration.queries.ts';
import { PeerMessage } from './collaboration-origin.tsx';
import { progressOf, requests, stateOf } from './collaboration-status.ts';
import { CompactionMarker, useCompactions } from './compaction-history.tsx';
import { ConditionWaitCard } from './condition-wait-card.tsx';
import { ConfirmationCard } from './confirmation-card.tsx';
import { ContinuationSource } from './continuation-source.tsx';
import { useContinueConversation } from './conversation-continuation.tsx';
import { ConversationLinks } from './conversation-links.tsx';
import { QuoteButton, useReferenceTarget } from './conversation-references.tsx';
import { DelegationSource } from './delegations.tsx';
import { ProposalSummary } from './direct-development.tsx';
import { ElapsedSeconds } from './elapsed-seconds.tsx';
import { EntityCard } from './entity-card.tsx';
import { executionHistory } from './execution-history.ts';
import { segmentExploration } from './exploration-group.ts';
import { ExplorationGroup } from './exploration-group.tsx';
import { FileCards } from './file-card.tsx';
import { fileBundles } from './file-display.ts';
import { MessageActions, UndoneMessage } from './history-actions.tsx';
import { PermissionRecord, permissionHistory } from './permission-history.tsx';
import { locationKey, useReadingPosition } from './reading-position.ts';
import { ReplyMarkdown } from './reply-markdown.tsx';
import { SelectionQuote } from './selection-quote.tsx';
import { useSessionTimers } from './session-timers.queries.ts';
import { type TodoSnapshot, todoCounts, todoSnapshots } from './todo-list.ts';
import { TodoCard } from './todo-list.tsx';
import { DelegatedTool, type ToolResult, ToolRow } from './tool-row.tsx';
import { TurnMinimap } from './turn-minimap.tsx';
import { TurnResult } from './turn-result.tsx';
import { UserMessage } from './user-message.tsx';
import { WorkLinks } from './work-links.tsx';
import { WorkMenu } from './work-menu.tsx';
import { useOpenWork, useVisitWorkOwner } from './work-navigation.ts';
import { ImplementationPlan } from './workspace-context.tsx';
import { inWorkspace, openPanel } from './workspace-state.ts';

/** 确认卡承担审批。同轮汇总只合并成功返回且在当前历史中确实有定位的委派。 */
function representedByCard(tool: string, result: ToolResult | undefined, ctx: Rendered): boolean {
  if (!tool.startsWith(MCP_ASSISTANT_TOOL_PREFIX)) return false;
  if (result?.data.status !== 'completed' || result.data.output === undefined) return false;
  let output: unknown;
  try {
    output = JSON.parse(result.data.output);
  } catch (error) {
    // opencode 可截断工具输出。此时保留普通操作行，用户仍可查看原文。
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (!output || typeof output !== 'object') return false;
  const name = tool.slice(MCP_ASSISTANT_TOOL_PREFIX.length);
  if (name === AssistantToolName.DelegateWork && 'id' in output)
    return typeof output.id === 'string' && ctx.work.delegated.has(output.id);
  if (name === AssistantToolName.SessionSpawn && 'delegationId' in output)
    return typeof output.delegationId === 'string' && ctx.work.delegated.has(output.delegationId);
  if (name === AssistantToolName.SessionSend && 'messageId' in output)
    return typeof output.messageId === 'string' && ctx.peers.has(output.messageId);
  return needsConfirmationOutputSchema.safeParse(output).success;
}

const charts = new Set(
  [AssistantToolName.ShowChart, AssistantToolName.ShowFlowchart].map((name) => MCP_ASSISTANT_TOOL_PREFIX + name),
);

function PermissionCard({
  conversation,
  entry,
  permissions,
}: {
  conversation: AssistantConversationDTO;
  entry: Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.Permission }>;
  permissions: ReturnType<typeof permissionHistory>;
}) {
  const reply = useReplyAssistantPermission();
  const { permissionId, permission, patterns } = entry.data;
  const open =
    permissions.pending.get(permissionId) === entry.seq &&
    conversation.pendingPermissions.find((p) => p.permissionId === permissionId);
  if (!open) {
    if (permissions.foldedPermissionSeqs.has(entry.seq)) return null;
    return <PermissionRecord request={entry.data} decision={permissions.replies.get(entry.seq)} />;
  }
  const call = open.callId ? permissions.calls.get(open.callId) : undefined;
  const answer = (decision: PermissionDecision) => reply.mutate({ id: conversation.id, permissionId, reply: decision });
  return (
    <section className={cards.card} data-tone="wait" aria-label={C.permissionTitle}>
      <header className={cards.cardHead}>
        <span className={cards.tile} data-tone="accent" aria-hidden="true">
          <Icon name="lock" size="sm" />
        </span>
        <span className={cards.cardHeading}>
          <span className={cards.cardTitle}>{C.permissionTitle}</span>
        </span>
        <QuoteButton
          citation={{
            kind: 'card',
            text: [
              C.permissionTitle,
              open.reason,
              open.bashGrant?.command ?? ATTEMPT_COPY.permission(permission, patterns.join(' ')),
            ]
              .filter(Boolean)
              .join('\n'),
          }}
        />
      </header>
      {open.reason && <p>{open.reason}</p>}
      {open.bashGrant !== null && patterns.length === 1 && patterns[0] === '*' && (
        <p className="hint">{C.wildcardPermission}</p>
      )}
      {permission === SKILL_PERMISSION && <p className="hint">{C.skillPermissionNotice}</p>}
      <pre className={cards.json}>
        {open.bashGrant?.command ??
          ATTEMPT_COPY.permission(permission, patterns.join(permission === SKILL_PERMISSION ? '\n' : ' '))}
      </pre>
      {call &&
        call.tool === permission &&
        patterns.length === 1 &&
        patterns[0] === '*' &&
        Object.keys(call.input).length > 0 && <pre className={cards.json}>{JSON.stringify(call.input, null, 2)}</pre>}
      {open.bashGrant && <p className="hint">{open.bashGrant.directory}</p>}
      <div className={cards.actions}>
        <Button size="sm" variant="primary" disabled={reply.isPending} onClick={() => answer(PermissionDecision.Once)}>
          {C.permissionAllowOnce}
        </Button>
        {open.bashGrant !== null && (
          <Button size="sm" disabled={reply.isPending} onClick={() => answer(PermissionDecision.Always)}>
            {C.permissionConversation}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={reply.isPending} onClick={() => answer(PermissionDecision.Reject)}>
          {C.permissionReject}
        </Button>
      </div>
      {reply.isError && <ErrorState error={reply.error} />}
    </section>
  );
}

function DelegatedTurn({ id, jobs }: { id: string; jobs: Extract<CollaborationDTO, { kind: 'delegation' }>[] }) {
  const visit = useVisitWorkOwner();
  const chats = useQuery({ ...conversationsQuery, enabled: false });
  const open = useOpenWork();
  const summary = COLLABORATION_COPY.turn(jobs.length);
  const rows = jobs.map((job) => {
    const child = chats.data?.find((c) => c.id === job.childId);
    const pending = requests(job, child);
    const label = pending
      ? COLLABORATION_COPY.waiting
      : job.queuePosition
        ? WORKBENCH_COPY.queued
        : progressOf(job, child);
    return { job, pending, label, state: stateOf(job, child) };
  });
  const states = [...Map.groupBy(rows, (row) => row.label)].map(([name, items]) =>
    items.length === jobs.length ? name : ENTITY_COPY.delegationState(name, items.length),
  );
  return (
    <section className={`${cards.card} ${cards.result} ${styles.work}`}>
      <button
        className={styles.delegated}
        type="button"
        aria-label={summary}
        aria-description={states.join(' · ')}
        onClick={() => {
          openPanel(id, 'collaboration');
          visit(id);
        }}
      >
        <span className={cards.tile} data-tone="accent">
          <Icon name="team" />
        </span>
        <strong>{summary}</strong>
        {states.map((state) => (
          <span className={cards.chip} key={state}>
            {state}
          </span>
        ))}
        <span>
          {ENTITY_COPY.collaboration}
          <Icon name="chevRight" size="sm" />
        </span>
      </button>
      <ul className={styles.jobs}>
        {rows.map(({ job, label, pending, state }) => (
          <li key={job.id} className={styles.job}>
            <button
              type="button"
              title={job.title}
              aria-label={job.title}
              aria-description={[job.targetProjectName, label].filter(Boolean).join(' · ')}
              data-status={state}
              onClick={() => open(job)}
            >
              <span className={state === 'active' ? 'dot pulse' : 'dot'} aria-hidden="true" />
              <span className="ellipsis grow">{job.title}</span>
              {job.targetProjectName && <span className={`ellipsis ${styles.jobTarget}`}>{job.targetProjectName}</span>}
              {pending > 0 ? (
                <span className={cards.chip} data-status="pending">
                  {COLLABORATION_COPY.requests(pending)}
                </span>
              ) : (
                <span className={styles.jobState}>{label}</span>
              )}
            </button>
            <WorkMenu card item={job} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function workByMessage(entries: readonly TranscriptEntry[], items: CollaborationDTO[]) {
  const references = new Map<string, number>();
  const delegated = new Set<string>();
  const turns = new Set<number>();
  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.UserMessage) turns.add(entry.seq);
    if (entry.kind !== TranscriptEntryKind.EntityRef) continue;
    const key = `${entry.data.kind}:${entry.data.id}`;
    if (!references.has(key)) references.set(key, entry.seq);
  }
  const cards = new Map<number, CollaborationDTO[]>();
  for (const item of items) {
    const seq = references.get(`${item.kind}:${item.id}`) ?? item.seq;
    if (seq !== null) cards.set(seq, [...(cards.get(seq) ?? []), item]);
    if (item.kind === 'delegation' && seq !== null && turns.has(seq)) delegated.add(item.id);
  }
  return { cards, references, delegated };
}

type Rendered = {
  remote: ReturnType<typeof commandGroups>;
  bundles: ReturnType<typeof fileBundles>['bundles'];
  peers: ReadonlyMap<string, SessionMessageDTO>;
  work: ReturnType<typeof workByMessage>;
  conditions: Map<number, ConditionWaitDTO>;
  loadingWork: boolean;
  refreshingWork: boolean;
  permissions: ReturnType<typeof permissionHistory>;
  conversation: AssistantConversationDTO;
  confirmations: ReadonlyMap<string, AssistantConfirmationDTO>;
  results: ReadonlyMap<string, ToolResult>;
  onContinue: (() => void) | null;
  onPreview: () => void;
  onMessageToggle: () => void;
  /** Where the latest turn starts: the last user message's `seq`. */
  turnStart: number;
  planSeq: number | undefined;
  /** The `seq` of the last assistant text reply in `entries`. */
  latestReplySeq: number | undefined;
  /** The text or thinking the assistant is writing right now (a typing caret, the thinking's last lines). */
  writingKey: string | number | undefined;
  /** How long each thinking part took, by `partId`. */
  seconds: ReadonlyMap<string, number>;
  /** Valid `todowrite` snapshots by ToolCall `seq`. */
  todos: ReadonlyMap<number, TodoSnapshot>;
};

const keyOf = (entry: TranscriptEntry) => ('partId' in entry ? entry.partId : entry.seq);

function MessageAttachments({
  attachments,
}: {
  attachments: NonNullable<
    Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.UserMessage }>['data']['attachments']
  >;
}) {
  const target = useReferenceTarget();
  return (
    <SentAttachments
      attachments={attachments}
      onReselect={target ? (file, source) => target.current?.({ kind: 'attachment', file }, source) : undefined}
    />
  );
}

function Body({ entry, ctx, fresh }: { entry: TranscriptEntry; ctx: Rendered; fresh: boolean }): ReactNode {
  switch (entry.kind) {
    case TranscriptEntryKind.UserMessage:
      return (
        <div className={styles.userTurn}>
          <UserMessage text={entry.data.text} onPreview={ctx.onPreview} onToggle={ctx.onMessageToggle} />
          {entry.data.workRefs && <WorkLinks refs={entry.data.workRefs} />}
          {entry.data.attachments !== undefined && <MessageAttachments attachments={entry.data.attachments} />}
          {entry.data.skills !== undefined && <UsedSkills skills={entry.data.skills} />}
          {(!ctx.conversation.busy || entry.seq < ctx.turnStart) && (
            <MessageActions conversation={ctx.conversation} seq={entry.seq} text={entry.data.text} />
          )}
        </div>
      );
    case TranscriptEntryKind.Text:
      return (
        <div className={ctx.writingKey === keyOf(entry) ? `${styles.reply} ${styles.streaming}` : styles.reply}>
          <ReplyMarkdown source={entry.data.text} />
        </div>
      );
    case TranscriptEntryKind.Reasoning:
      if (ctx.conversation.delegationParentId) return null;
      return (
        <ThinkingBlock
          text={entry.data.text}
          seconds={ctx.seconds.get(entry.partId)}
          writing={ctx.writingKey === entry.partId}
        />
      );
    case TranscriptEntryKind.ToolCall: {
      const result = ctx.results.get(entry.data.callId);
      if (
        entry.data.tool === MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment &&
        result?.data.status === 'completed'
      ) {
        const plan = readDevelopmentProposal(result.data.output);
        if (plan) return <ProposalSummary plan={plan} />;
      }
      if (representedByCard(entry.data.tool, result, ctx)) return null;
      // Only a call of the turn in progress can still run; one left without a result earlier was stopped.
      const running = ctx.conversation.busy && entry.seq > ctx.turnStart;
      if (
        ctx.conversation.delegationParentId ||
        entry.data.tool === MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.DelegateWork
      )
        return <DelegatedTool tool={entry.data.tool} result={result} busy={running} />;
      const steps = ctx.remote.get(entry.seq);
      if (steps) return steps.length ? <CommandGroup id={ctx.conversation.id} steps={steps} busy={running} /> : null;
      const todoSnapshot =
        entry.data.tool === 'todowrite' && result?.data.status === 'completed' ? ctx.todos.get(entry.seq) : undefined;
      if (todoSnapshot !== undefined) {
        return <TodoCard items={todoSnapshot.items} previous={todoSnapshot.previous} />;
      }
      const action = (
        <ToolRow
          call={entry}
          conversationId={ctx.conversation.id}
          directory={ctx.conversation.workspace?.directory}
          result={result}
          busy={running}
          autoPermissions={ctx.permissions.mergedByToolSeq.get(entry.seq)}
        />
      );
      return charts.has(entry.data.tool) && result?.data.status === 'completed' ? (
        <details className="hint">
          <summary>{S.chart}</summary>
          {action}
        </details>
      ) : (
        action
      );
    }
    case TranscriptEntryKind.ToolResult:
      // Shown with its call.
      return null;
    case TranscriptEntryKind.Permission:
      return <PermissionCard conversation={ctx.conversation} entry={entry} permissions={ctx.permissions} />;
    case TranscriptEntryKind.PermissionReply:
      return null;
    case TranscriptEntryKind.Confirmation: {
      const confirmation = ctx.confirmations.get(entry.data.confirmationId);
      return confirmation === undefined ? null : <ConfirmationCard confirmation={confirmation} />;
    }
    case TranscriptEntryKind.Attachment: {
      const files = ctx.bundles.get(entry.seq);
      return files && <FileCards conversation={ctx.conversation} files={files} />;
    }
    case TranscriptEntryKind.EntityRef: {
      const work = ctx.work.cards
        .get(entry.seq)
        ?.find((item) => item.kind === entry.data.kind && item.id === entry.data.id);
      const first = ctx.work.references.get(`${entry.data.kind}:${entry.data.id}`);
      if (
        first !== entry.seq &&
        first !== undefined &&
        ctx.work.cards.get(first)?.some((item) => item.id === entry.data.id && item.kind === entry.data.kind)
      )
        return null;
      // 新引用可能先于摘要刷新到达。不能用旧的空摘要把新卡导向完整页，已有的旧卡也不必随刷新隐藏。
      if (
        !work &&
        (ctx.loadingWork || (fresh && ctx.refreshingWork)) &&
        (entry.data.kind === EntityKind.Task ||
          entry.data.kind === EntityKind.GitReview ||
          entry.data.kind === EntityKind.Design ||
          entry.data.kind === EntityKind.Initiative ||
          entry.data.kind === EntityKind.Batch ||
          entry.data.kind === EntityKind.Schedule ||
          entry.data.kind === EntityKind.Deck ||
          entry.data.kind === EntityKind.KnowledgeConversation)
      )
        return (
          <span className="hint" aria-busy="true">
            {entry.data.title} · {COMMON_COPY.loading}
          </span>
        );
      return <EntityCard entity={entry.data} work={work} />;
    }
    case TranscriptEntryKind.Chart:
      return <ChartCard chart={entry.data.chart} fresh={fresh} />;
    case TranscriptEntryKind.System: {
      if (entry.data.sessionMessageId) {
        const message = ctx.peers.get(entry.data.sessionMessageId);
        return message ? <PeerMessage message={message} /> : null;
      }
      // Same notice as a task step's stream, e.g. why opencode is retrying the model request (D163).
      const label = TRANSCRIPT_SYSTEM_LABEL[entry.data.event];
      if (entry.data.skill) return <UsedSkills skills={[entry.data.skill]} label={label} />;
      const { detail } = entry.data;
      return <p className={styles.system}>{detail === undefined ? label : STREAM_COPY.noticeDetail(label, detail)}</p>;
    }
    case TranscriptEntryKind.Error: {
      // The provider's own words, when it sent some (opencode's error data).
      const said = entry.data.details?.message;
      const overflow = entry.data.details?.opencodeErrorName === 'ContextOverflowError';
      return (
        <div className={styles.error} role="status">
          <Icon name="alert" size="sm" />
          <span className="grow">
            <span className={styles.errorTitle}>
              {overflow ? ASSISTANT_CONTINUATION_COPY.overflow : ERROR_COPY[entry.data.code]}
            </span>
            {typeof said === 'string' && <span className={styles.errorMessage}>{said}</span>}
            <details>
              <summary>{COMMON_COPY.errorDetails}</summary>
              <span className={`${styles.errorMessage} mono`}>
                {entry.data.code} · {entry.data.message}
              </span>
            </details>
          </span>
          {overflow && entry.seq > ctx.turnStart && ctx.onContinue !== null && (
            <Button size="sm" variant="ghost" onClick={ctx.onContinue}>
              {ASSISTANT_CONTINUATION_COPY.action}
            </Button>
          )}
        </div>
      );
    }
  }
}

/** 单条历史记录可能来自旧版。重试只重读记录和确认卡片，不重新执行工具。 */
function useHistoryError(conversationId: string, message: string) {
  const client = useQueryClient();
  return useCallback(
    ({ error, reset }: ErrorComponentProps) => {
      const retry = async () => {
        await Promise.all([
          client.invalidateQueries({ queryKey: conversationTranscript(conversationId).key }),
          client.invalidateQueries({ queryKey: confirmationsQuery(conversationId).queryKey, exact: true }),
        ]);
        reset();
      };
      return <ErrorState error={error} message={message} onRetry={() => void retry()} />;
    },
    [client, conversationId, message],
  );
}

const Message = memo(function Message({
  entry,
  ctx,
  fresh,
}: {
  entry: TranscriptEntry;
  ctx: Rendered;
  /** Arrived after the conversation opened: a chart grows in (35 §5.4). */
  fresh: boolean;
}) {
  const work = ctx.work.cards.get(entry.seq) ?? [];
  const wait = ctx.conditions.get(entry.seq);
  const jobs = work.filter((item) => item.kind === 'delegation');
  const body = Body({ entry, ctx, fresh });
  if (body === null) return null;
  return (
    <div
      className={styles.message}
      data-message-key={locationKey(entry)}
      tabIndex={-1}
      data-kind={entry.kind}
      data-fresh={fresh || undefined}
    >
      <UndoneMessage conversation={ctx.conversation} seq={entry.seq}>
        {body}
        {entry.kind === TranscriptEntryKind.Text && (!ctx.conversation.busy || entry.seq < ctx.turnStart) && (
          <MessageActions
            conversation={ctx.conversation}
            seq={entry.seq}
            text={entry.data.text}
            reply
            latest={entry.seq === ctx.latestReplySeq}
          />
        )}
        {entry.kind === TranscriptEntryKind.Text && ctx.planSeq === entry.seq && (
          <ImplementationPlan conversation={ctx.conversation} source={entry.data.text} seq={entry.seq} />
        )}
      </UndoneMessage>
      {entry.kind !== TranscriptEntryKind.EntityRef &&
        work.map(
          (item) =>
            item.kind !== 'delegation' &&
            item.kind !== 'specialist' && <EntityCard key={`${item.kind}:${item.id}`} entity={item} work={item} />,
        )}
      {wait && <ConditionWaitCard item={wait} />}
      {jobs.length > 0 && <DelegatedTurn id={ctx.conversation.id} jobs={jobs} />}
    </div>
  );
});

/** The working indicator (15 §6): the assistant's mark turning and a line of light passing over the words. */
function Thinking({
  queuePosition,
  label,
  startedAt,
}: {
  queuePosition: number | null;
  label?: string | undefined;
  startedAt?: number | undefined;
}) {
  const text = queuePosition !== null ? ATTEMPT_COPY.queued(queuePosition) : (label ?? C.thinking);
  return (
    <div className={`${styles.message} ${styles.thinking}`} role="status" data-testid="assistant-thinking">
      <Character mood="thinking" />
      <span className="shimmer">{text}</span>
      {queuePosition === null && startedAt !== undefined && (
        <ElapsedSeconds since={startedAt} className={cards.actionDuration} />
      )}
    </div>
  );
}

function Stream({
  conversation,
  entries,
  partStarts,
  pages,
}: {
  conversation: AssistantConversationDTO;
  entries: readonly TranscriptEntry[];
  partStarts: ReadonlyMap<string, number>;
  pages: ReturnType<typeof useAssistantHistory>['pages'];
}) {
  const compactions = useCompactions(conversation.id, entries);
  const messageError = useHistoryError(conversation.id, C.messageUnavailable);
  const { data: confirmations, isPending: loadingConfirmations } = useQuery(confirmationsQuery(conversation.id));
  const onContinue = useContinueConversation()?.start ?? null;
  const [openedThrough] = useState(() => Math.max(pages.data?.pages[0]?.lastSeq ?? 0, entries.at(-1)?.seq ?? 0));
  const last = entries.at(-1);
  const results = useMemo(
    () =>
      new Map(entries.flatMap((e) => (e.kind === TranscriptEntryKind.ToolResult ? [[e.data.callId, e] as const] : []))),
    [entries],
  );
  const permissions = useMemo(() => permissionHistory(entries), [entries]);
  const todos = useMemo(() => todoSnapshots(entries, results), [entries, results]);
  const turnStart = entries.findLast((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq ?? -1;
  const latestReplySeq = entries.findLast((e) => e.kind === TranscriptEntryKind.Text)?.seq;
  const writingKey =
    conversation.busy && last !== undefined && 'partId' in last && last.data.text !== '' ? keyOf(last) : undefined;
  const seconds = useMemo(() => thinkingSeconds(entries, partStarts), [entries, partStarts]);
  const planSeq =
    !conversation.busy &&
    conversation.usage.latest?.agent?.role === DevelopmentRole.Plan &&
    conversation.usage.latest.status === AssistantTurnStatus.Completed
      ? entries.findLast((e) => e.kind === TranscriptEntryKind.Text && e.seq > turnStart)?.seq
      : undefined;
  const summary = useQuery(collaborationsQuery(conversation.id));
  const waits = useSessionTimers(conversation.id).data?.conditions;
  const conditions = useMemo(() => new Map(waits?.map((w) => [w.sourceSeq, w])), [waits]);
  const items = summary.data?.items;
  const messages = summary.data?.messages;
  const peers = useMemo(() => new Map(messages?.map((m) => [m.id, m])), [messages]);
  const loadingWork = summary.isPending;
  const refreshingWork = summary.isRefetching;
  const work = useMemo(() => workByMessage(entries, items ?? []), [entries, items]);
  const { ordered, bundles } = useMemo(() => fileBundles(entries), [entries]);
  const remote = useMemo(() => commandGroups(ordered, results), [ordered, results]);
  const lastLength = last !== undefined && 'partId' in last ? last.data.text.length : 0;
  // 会话往来的正文由协作查询补齐，可能晚于最后一条回复。只在仍跟随最新消息时贴底。
  const liveCount = entries.filter((entry) => entry.seq > openedThrough).length;
  // 折叠按钮在正文测量之后才占用高度。首次加载多条长消息时按最终高度贴底。
  const [previews, onPreview] = useReducer((value: number) => value + 1, 0);
  const stick = useStickToBottom(
    `${last?.seq}:${lastLength}:${conversation.busy}:${confirmations?.length ?? 0}:${peers.size}:${previews}`,
    liveCount,
  );
  const ctx = useMemo<Rendered>(
    () => ({
      bundles,
      remote,
      conversation,
      work,
      conditions,
      loadingWork,
      refreshingWork,
      peers,
      permissions,
      confirmations: new Map((confirmations ?? []).map((c) => [c.id, c])),
      results,
      onContinue,
      onPreview,
      onMessageToggle: stick.onScroll,
      turnStart,
      planSeq,
      latestReplySeq,
      writingKey,
      seconds,
      todos,
    }),
    [
      bundles,
      remote,
      conversation,
      work,
      conditions,
      loadingWork,
      refreshingWork,
      peers,
      permissions,
      confirmations,
      results,
      onContinue,
      stick.onScroll,
      turnStart,
      planSeq,
      latestReplySeq,
      writingKey,
      seconds,
      todos,
    ],
  );
  const history = useMemo(
    () => executionHistory(entries, ctx.confirmations, results, work.references),
    [entries, ctx.confirmations, results, work.references],
  );
  const segments = useMemo(
    () =>
      segmentExploration(ordered, {
        activeTurnStart: conversation.busy ? turnStart : null,
        results,
        seconds,
        mergedByToolSeq: permissions.mergedByToolSeq,
        foldedPermissions: permissions.foldedPermissionSeqs,
        foldedHistory: history.folded,
      }),
    [
      ordered,
      conversation.busy,
      turnStart,
      results,
      seconds,
      permissions.mergedByToolSeq,
      permissions.foldedPermissionSeqs,
      history.folded,
    ],
  );
  const latestTodo = todos.size > 0 ? [...todos.values()].at(-1) : undefined;
  const activeTodoSummary = latestTodo === undefined ? undefined : todoCounts(latestTodo.items);
  const thinkingLabel =
    activeTodoSummary?.active !== undefined
      ? DEV_COPY.runningTodo(activeTodoSummary.active.content, activeTodoSummary.completed, activeTodoSummary.total)
      : undefined;
  const renderMessage = (entry: TranscriptEntry) => (
    <CatchBoundary key={keyOf(entry)} getResetKey={() => conversation.id} errorComponent={messageError}>
      <Message entry={entry} ctx={ctx} fresh={entry.seq > openedThrough} />
    </CatchBoundary>
  );
  const renderEntry = (entry: TranscriptEntry) => {
    const records = history.groups.get(entry.seq);
    const marker = compactions.markers.get(entry.seq);
    return (
      <Fragment key={keyOf(entry)}>
        {!history.folded.has(entry.seq) && renderMessage(entry)}
        {records && (
          <details className={styles.execution} data-execution>
            <summary>{CONFIRM.process}</summary>
            {records.map(renderMessage)}
          </details>
        )}
        {marker && compactions.items && <CompactionMarker current={marker} items={compactions.items} />}
      </Fragment>
    );
  };
  // Writing text or thinking shows itself and a running call its own shimmer; otherwise the panel shows it is thinking.
  const runningCall = last?.kind === TranscriptEntryKind.ToolCall && !results.has(last.data.callId);
  const thinking = conversation.busy && writingKey === undefined && !runningCall;
  const scroll = useReadingPosition(conversation.id, stick, pages, loadingConfirmations);
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const oldest = pages.data?.pages.at(-1);
  const loadOlder = () => {
    const element = stick.ref.current?.querySelector<HTMLElement>('[data-kind]');
    if (element) anchor.current = { element, top: element.offsetTop };
    void pages.fetchNextPage();
  };
  // 使用同一条消息的位置差，等待请求时用户的滚动和底部新来的回复都不会计入补偿。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在旧页插入后恢复锚点。
  useLayoutEffect(() => {
    const previous = anchor.current;
    if (previous && stick.ref.current && previous.element.isConnected) {
      stick.ref.current.scrollTop += previous.element.offsetTop - previous.top;
      anchor.current = null;
    }
  }, [oldest?.before, stick.ref]);

  if (entries.length === 0 && !conversation.busy)
    return (
      <div className={styles.feed}>
        <AssistantWelcome conversation={conversation} />
      </div>
    );
  return (
    <>
      <div className={styles.feed} ref={stick.ref} onScroll={scroll} data-history>
        {pages.hasNextPage && (
          <Button size="sm" variant="ghost" pending={pages.isFetchingNextPage} onClick={loadOlder}>
            {C.earlierMessages}
          </Button>
        )}
        {summary.isError && <ErrorState error={summary.error} onRetry={() => void summary.refetch()} />}
        {compactions.query.isError && (
          <ErrorState error={compactions.query.error} onRetry={() => void compactions.query.refetch()} />
        )}
        {pages.isFetchNextPageError && <ErrorState error={pages.error} onRetry={loadOlder} />}
        {segments.map((segment) =>
          segment.kind === 'exploration' ? (
            <ExplorationGroup key={segment.group.key} group={segment.group}>
              {segment.group.entries.map(renderEntry)}
            </ExplorationGroup>
          ) : (
            renderEntry(segment.entry)
          ),
        )}
        {!conversation.busy &&
          inWorkspace(conversation) &&
          !conversation.delegationParentId &&
          conversation.usage.latest?.agent?.role === DevelopmentRole.Build && (
            <TurnResult conversation={conversation} entries={entries} turnStart={turnStart} />
          )}
        {thinking && (
          <Thinking
            queuePosition={conversation.queuePosition}
            label={thinkingLabel}
            startedAt={conversation.usage.latest?.startedAt}
          />
        )}
      </div>
      <SelectionQuote feed={stick.ref} />
      <TurnMinimap entries={entries} feedRef={stick.ref} onJump={stick.onScroll} />
      {!stick.following && <LatestButton unseen={stick.unseen} onClick={stick.toLatest} />}
    </>
  );
}

/** The conversation's message stream (15 §6), kept scrolled to the newest message. */
function ConversationHistory({ conversation }: { conversation: AssistantConversationDTO }) {
  const { pages, entries, partStarts } = useAssistantHistory(conversation.id);
  if (pages.data === undefined)
    return (
      <div className={styles.feed}>
        {pages.isError ? (
          <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />
        ) : (
          <p className="hint">{COMMON_COPY.loading}</p>
        )}
      </div>
    );
  return (
    <>
      {conversation.delegationParentId && (
        <DelegationSource childId={conversation.id} parentId={conversation.delegationParentId} />
      )}
      <ContinuationSource conversation={conversation} />
      <ConversationLinks conversation={conversation}>
        <Stream conversation={conversation} entries={entries} partStarts={partStarts} pages={pages} />
      </ConversationLinks>
    </>
  );
}

export function MessageList({ conversation }: { conversation: AssistantConversationDTO }) {
  const historyError = useHistoryError(conversation.id, C.historyUnavailable);
  return (
    <CatchBoundary getResetKey={() => conversation.id} errorComponent={historyError}>
      <ConversationHistory conversation={conversation} />
    </CatchBoundary>
  );
}
