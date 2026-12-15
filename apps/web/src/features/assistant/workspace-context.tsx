import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  builtinSkillId,
  DevelopmentRole,
  EntityKind,
  getAssistantContextOp,
  getAssistantTodosOp,
  TranscriptEntryKind as Kind,
  type TranscriptEntry,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { WINDOW_COPY as K } from '../../copy/context-window.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SUMMARY_COPY as S } from '../../copy/summary.ts';
import { useSkillDraft, useTextDraft } from '../../state/use-text-draft.ts';
import { ContextDrawer } from '../context/context-drawer.tsx';
import { useCompact } from '../context/manual-compact.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { skillCatalogQuery, skillsQuery } from '../skills/skills.queries.ts';
import { useAssistantHistory, useSendMessage, useUpdateConversation } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { collaborationsQuery } from './collaboration.queries.ts';
import { useDelivery } from './development-delivery.tsx';
import { EntityCard } from './entity-card.tsx';
import { locateMessage, locationKey } from './reading-position.ts';
import { describeTool } from './tool-label.ts';
import s from './workspace.module.css';
import { changesQuery, inWorkspace, revealConversation, useTabScroll } from './workspace-state.ts';

export function ImplementationPlan({
  conversation: c,
  source,
  seq,
}: {
  conversation: AssistantConversationDTO;
  source: string;
  seq: number;
}) {
  const delivery = useDelivery(c.workspace?.branch ?? null, null);
  const [text, set] = useTextDraft(`plan:${c.id}:${seq}`, source);
  const [open, setOpen] = useState(false);
  const update = useUpdateConversation(),
    send = useSendMessage();
  const context = useAssistantPage();
  const busy = update.isPending || send.isPending;
  return (
    <>
      <button type="button" className="btn sm" disabled={c.busy} onClick={() => setOpen(true)}>
        {C.implement}
      </button>
      <Dialog
        open={open}
        title={C.plan}
        description={C.review}
        onOpenChange={setOpen}
        footer={
          <>
            <Button disabled={busy} onClick={() => setOpen(false)}>
              {C.closePlan}
            </Button>
            <Button
              variant="primary"
              pending={busy}
              disabled={!text.trim() || c.busy || !delivery.value}
              onClick={() => {
                update.mutate(
                  { id: c.id, agentId: DevelopmentRole.Build },
                  {
                    onSuccess: () =>
                      send.mutate(
                        { id: c.id, text: C.instructions(text.trim()), context, delivery: delivery.value },
                        { onSuccess: () => setOpen(false) },
                      ),
                  },
                );
              }}
            >
              {C.confirm}
            </Button>
          </>
        }
      >
        <p>{c.workspace?.directory}</p>
        <textarea className="input" rows={12} aria-label={C.plan} value={text} onChange={(e) => set(e.target.value)} />
        {delivery.fields}
        {update.isError && <ErrorState error={update.error} />}
        {send.isError && <ErrorState error={send.error} />}
      </Dialog>
    </>
  );
}

const todoStatus = (name: string) =>
  name === 'pending' || name === 'in_progress' || name === 'completed' || name === 'cancelled' ? C[name] : name;
function sessionData(entries: TranscriptEntry[], busy: boolean) {
  const last = entries.findLast((e) => e.kind === Kind.UserMessage);
  const turn = entries.filter((e) => e.seq > (last?.seq ?? 0));
  const finished = new Set(turn.flatMap((e) => (e.kind === Kind.ToolResult ? [e.data.callId] : [])));
  const tools = busy
    ? turn.flatMap((e) =>
        e.kind === Kind.ToolCall && !finished.has(e.data.callId) ? [describeTool(e.data.tool, e.data.input).title] : [],
      )
    : [];
  const loaded = [
    ...(last?.kind === Kind.UserMessage ? (last.data.skills ?? []) : []),
    ...turn.flatMap((e) => (e.kind === Kind.System && e.data.skill ? [e.data.skill] : [])),
  ];
  const error = turn.findLast((e) => e.kind === Kind.Error);
  return {
    tools,
    loaded: [...new Set(loaded.map((skill) => `${skill.name} · v${skill.version}`))],
    error: error?.kind === Kind.Error ? ERROR_COPY[error.data.code] : undefined,
  };
}
export function WorkspaceContext({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const id = c.id;
  const returnFocus = useRef<HTMLButtonElement>(null);
  const [details, show] = useState(false);
  const history = useAssistantHistory(id);
  const { entries } = history;
  const compact = useCompact();
  const latest = c.usage.latest;
  const project = useQuery(projectsQuery).data?.find((p) => p.id === c.projectId);
  const context = useQuery({
    queryKey: ['context', 'assistant', id],
    queryFn: () => callOperation(getAssistantContextOp, { id }),
  });
  const todoEvent = entries.findLast((e) => e.kind === Kind.ToolResult && e.data.tool === 'todowrite');
  const todos = useQuery({
    queryKey: ['todos', id, todoEvent?.seq],
    queryFn: () => callOperation(getAssistantTodosOp, { id }),
  });
  const [selected] = useSkillDraft(id);
  const library = useQuery({ ...skillsQuery, enabled: selected.length > 0 });
  const catalog = useQuery({ ...skillCatalogQuery, enabled: selected.length > 0 });
  const names = selected.map(
    (key) =>
      library.data?.find((skill) => skill.id === key)?.name ??
      catalog.data?.builtin.find((skill) => builtinSkillId(skill.name) === key)?.name ??
      key,
  );
  const data = context.data;
  const disabled =
    !data?.management?.enabled && (c.busy || latest?.status === AssistantTurnStatus.Running)
      ? S.manualBusy
      : c.archived
        ? S.manualArchived
        : !latest
          ? S.manualEmpty
          : data?.manual === 'offline'
            ? S.manualOffline
            : data?.management?.checkpoint?.stage === 'building'
              ? K.queued
              : data?.manual === 'ready'
                ? undefined
                : S.manualUnavailable;
  const help = data?.management?.enabled ? K.help : S.manualHelp;
  const used = data?.measuredInput,
    limit = data?.lastSent?.limit ?? data?.limit;
  const { loaded, tools, error } = sessionData(entries, c.busy);
  const work = useQuery(collaborationsQuery(id));
  const tasks = work.data?.items.filter((item) => item.kind === EntityKind.Task) ?? [];
  const jump = (e: TranscriptEntry, source: HTMLElement) => {
    revealConversation(id, source);
    locateMessage(id, locationKey(e));
  };
  const scroll = useTabScroll(c.id);
  return (
    <div className={s.column}>
      <div ref={scroll} className={s.scroll}>
        <dl className={s.summary}>
          <dt>{C.project}</dt>
          <dd>{project?.name ?? C.none}</dd>
          {inWorkspace(c) && (
            <>
              <dt>{C.directory}</dt>
              <dd>{c.workspace.directory}</dd>
              <dt>{C.branch}</dt>
              <dd>
                <Branch conversation={c} />
              </dd>
            </>
          )}
          <dt>{C.model}</dt>
          <dd>{latest?.model ?? data?.model ?? C.unknown}</dd>
          {latest?.agent && (
            <>
              <dt>{C.latestAgent}</dt>
              <dd>{latest.agent.name}</dd>
              <dt>{C.granted}</dt>
              <dd>{latest.agent.tools.join('、') || C.none}</dd>
            </>
          )}
          <dt>{C.usage}</dt>
          <dd>
            {used?.toLocaleString() ?? C.unknown} / {limit?.toLocaleString() ?? C.unknown}{' '}
            {used != null && limit ? `${Math.round((100 * used) / limit)}%` : ''}
          </dd>
          <dt>{C.selected}</dt>
          <dd>{names.join('、') || C.none}</dd>
          <dt>{C.loaded}</dt>
          <dd>{loaded.join('、') || C.none}</dd>
          <dt>{C.runningTools}</dt>
          <dd>{tools.join('、') || C.none}</dd>
          {error && (
            <>
              <dt>{C.error}</dt>
              <dd>{error}</dd>
            </>
          )}
        </dl>
        <div className={s.tools}>
          <button ref={returnFocus} type="button" className="btn sm" onClick={() => show(true)}>
            {C.details}
          </button>
          <Button
            size="sm"
            pending={compact.isPending}
            disabled={!!disabled}
            title={disabled ?? help}
            onClick={() => compact.mutate(id)}
          >
            {data?.management?.enabled ? K.manual : C.compact}
          </Button>
        </div>
        {(compact.isPending || compact.isSuccess) && (
          <p role="status">{compact.isPending ? K.pending : compact.data}</p>
        )}
        <p className="hint">{disabled ?? help}</p>
        {data?.management && (
          <p className="hint">
            {!data.management.enabled
              ? S.disabled
              : data.management.applied
                ? S.lastApplied
                : data.summary
                  ? S.pending
                  : data.budget
                    ? S.notApplied
                    : S.noReceipt}
          </p>
        )}
        {data?.summary && (!data.management || data.management.legacy) && <p>{data.summary.summaryText}</p>}
        {!!data?.management?.references.length && (
          <details>
            <summary>
              {S.latest} · {data.management.references.length}
            </summary>
            {data.management.references.map((r) => (
              <p key={r.messageId + r.partId + r.quote}>
                {S.kind[r.kind]} · {r.quote}
              </p>
            ))}
          </details>
        )}
        {compact.isError && <ErrorState error={compact.error} />}
        {context.isError && <ErrorState error={context.error} onRetry={() => void context.refetch()} />}
        <ContextDrawer returnFocus={returnFocus} open={details} onOpenChange={show} source="assistant" id={id} />
        <h3>{C.todo}</h3>
        {todos.isPending ? (
          <p>{COMMON_COPY.loading}</p>
        ) : todos.isError ? (
          <ErrorState error={todos.error} onRetry={() => void todos.refetch()} />
        ) : !todos.data.items.length ? (
          <p className="hint">{C.emptyTodo}</p>
        ) : (
          <ol>
            {todos.data.items.map((todo) => (
              <li key={todo.content}>
                {todoStatus(todo.status)} · {todo.content}
              </li>
            ))}
          </ol>
        )}
        <h3>{C.related}</h3>
        {tasks.map((task) => (
          <EntityCard key={task.id} entity={task} work={task} />
        ))}
        {work.isError && <ErrorState error={work.error} onRetry={() => void work.refetch()} />}
        {work.isSuccess && !tasks.length && <p className="hint">{C.none}</p>}
        <details>
          <summary>{C.messages}</summary>
          {history.pages.hasNextPage && (
            <Button size="sm" onClick={() => void history.pages.fetchNextPage()}>
              {C.source}
            </Button>
          )}
          {entries.map((e) =>
            e.kind === Kind.UserMessage || e.kind === Kind.Text ? (
              <button type="button" key={e.seq} className={s.jump} onClick={(event) => jump(e, event.currentTarget)}>
                #{e.seq} {e.data.text.slice(0, 72)}
              </button>
            ) : null,
          )}
        </details>
      </div>
    </div>
  );
}
export function Branch({ conversation: c }: { conversation: Parameters<typeof changesQuery>[0] }) {
  const query = useQuery(changesQuery(c));
  return <>{query.data ? (query.data.branch ?? query.data.commit?.slice(0, 12) ?? C.detached) : C.unknown}</>;
}
