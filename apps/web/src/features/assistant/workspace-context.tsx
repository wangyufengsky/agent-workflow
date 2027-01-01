import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  builtinSkillId,
  compactAssistantOp,
  DevelopmentRole,
  EntityKind,
  getAssistantContextOp,
  hostSkillName,
  TranscriptEntryKind as Kind,
  type TranscriptEntry,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { CONTEXT_COPY } from '../../copy/context.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SKILLS_COPY } from '../../copy/skills.ts';
import { useSkillDraft, useTextDraft } from '../../state/use-text-draft.ts';
import { ContextDrawer } from '../context/context-drawer.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { skillCatalogQuery, skillsQuery } from '../skills/skills.queries.ts';
import { versionName } from '../skills/used-skills.tsx';
import {
  assistantTodosQuery,
  useAssistantHistory,
  useSendMessage,
  useUpdateConversation,
} from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { collaborationsQuery } from './collaboration.queries.ts';
import { workFor } from './collaboration-status.ts';
import { contextUsage } from './context-usage.ts';
import development from './development.module.css';
import { useDelivery } from './development-delivery.tsx';
import { EntityCard } from './entity-card.tsx';
import { locateMessage, locationKey } from './reading-position.ts';
import todoStyles from './todo-list.module.css';
import { todoCounts } from './todo-list.ts';
import { TodoItems } from './todo-list.tsx';
import { describeTool } from './tool-label.ts';
import s from './workspace.module.css';
import { changesQuery, inWorkspace, revealConversation, useTabScroll } from './workspace-state.ts';

export function useCompact() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(compactAssistantOp, { id }),
    onSuccess: async (_, id) => {
      await client.invalidateQueries({ queryKey: ['context', 'assistant', id] });
    },
  });
}

export function ImplementationPlan({
  conversation: c,
  source,
  seq,
}: {
  conversation: AssistantConversationDTO;
  source: string;
  seq: number;
}) {
  const [text, set] = useTextDraft(`plan:${c.id}:${seq}`, source);
  const [open, setOpen] = useState(false);
  const changes = changesQuery(c);
  const status = useQuery({ ...changes, enabled: open && !!changes.enabled, staleTime: 0 });
  const delivery = useDelivery(c.workspace, status.isError || status.isFetching ? undefined : status.data);
  const close = () => {
    delivery.reset();
    setOpen(false);
  };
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
        onOpenChange={close}
        footer={
          <>
            <Button disabled={busy} onClick={close}>
              {C.closePlan}
            </Button>
            <Button
              variant="primary"
              pending={busy}
              disabled={!text.trim() || c.busy || !delivery.request}
              onClick={() => {
                const request = delivery.request;
                if (!request) return;
                update.mutate(
                  { id: c.id, agentId: DevelopmentRole.Build },
                  {
                    onSuccess: () =>
                      send.mutate(
                        { id: c.id, text: C.instructions(text.trim()), context, ...request },
                        { onSuccess: close },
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
        <div className={development.content}>
          <code>{c.workspace?.directory}</code>
          {status.isError && <ErrorState error={status.error} onRetry={() => void status.refetch()} />}
          <textarea
            className={`input ${development.plan}`}
            rows={12}
            aria-label={C.plan}
            value={text}
            onChange={(e) => set(e.target.value)}
          />
          {delivery.fields}
          {update.isError && <ErrorState error={update.error} />}
          {send.isError && <ErrorState error={send.error} />}
        </div>
      </Dialog>
    </>
  );
}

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
    loaded: [...new Set(loaded.map(versionName))],
    error: error?.kind === Kind.Error ? ERROR_COPY[error.data.code] : undefined,
  };
}
export function WorkspaceContext({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const id = c.id;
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
  const todos = useQuery(assistantTodosQuery(id));
  const [selected] = useSkillDraft(id);
  const library = useQuery({ ...skillsQuery, enabled: selected.length > 0 });
  const catalog = useQuery({ ...skillCatalogQuery, enabled: selected.length > 0 });
  const names = selected.map(
    (key) =>
      library.data?.find((skill) => skill.id === key)?.name ??
      catalog.data?.builtin.find((skill) => builtinSkillId(skill.name) === key)?.name ??
      (hostSkillName(key) ? SKILLS_COPY.hostLabel(hostSkillName(key) ?? key) : key),
  );
  const data = context.data;
  const { used, limit, percent, estimated } = contextUsage(data);
  const { loaded, tools, error } = sessionData(entries, c.busy);
  const work = useQuery(collaborationsQuery(id));
  const related = workFor(id, work.data?.items ?? []).filter(
    (item) =>
      item.kind === EntityKind.Task || item.kind === EntityKind.KnowledgeConversation || item.kind === EntityKind.Deck,
  );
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
          <dt>{estimated ? CONTEXT_COPY.afterCompaction : C.usage}</dt>
          <dd>
            {used?.toLocaleString() ?? C.unknown} / {limit?.toLocaleString() ?? C.unknown}{' '}
            {percent !== null && `${percent}%`}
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
        {data?.cache && (
          <details className={s.cache}>
            <summary>{CONTEXT_COPY.promptCache}</summary>
            <dl className={s.summary}>
              <dt>{CONTEXT_COPY.cacheRate}</dt>
              <dd>{CONTEXT_COPY.hitRate(data.cache.cacheHitRate)}</dd>
              <dt>{CONTEXT_COPY.mainPrefix}</dt>
              <dd>{CONTEXT_COPY.cacheReason[data.cache.mainReason]}</dd>
              <dt>{CONTEXT_COPY.cache}</dt>
              <dd>{data.cache.cacheRead.toLocaleString()}</dd>
              <dt>{CONTEXT_COPY.cacheWrite}</dt>
              <dd>{data.cache.cacheWrite.toLocaleString()}</dd>
            </dl>
            <p className="hint">{CONTEXT_COPY.cacheWindow(data.cache.requests)}</p>
          </details>
        )}
        <div className={s.tools}>
          <button type="button" className="btn sm" onClick={() => show(true)}>
            {C.details}
          </button>
          <Button
            size="sm"
            pending={compact.isPending}
            disabled={c.busy || latest === null || latest.status === AssistantTurnStatus.Running}
            onClick={() => compact.mutate(id)}
          >
            {C.compact}
          </Button>
        </div>
        {compact.isSuccess && <p role="status">{C.compacted}</p>}
        {data?.summary && <p>{data.summary.summaryText}</p>}
        {compact.isError && <ErrorState error={compact.error} />}
        {context.isError && <ErrorState error={context.error} onRetry={() => void context.refetch()} />}
        <ContextDrawer open={details} onOpenChange={show} source="assistant" id={id} />
        <div className={todoStyles.railHeader}>
          <h3>{C.todo}</h3>
          {todos.data &&
            todos.data.items.length > 0 &&
            (() => {
              const { completed, total, percent } = todoCounts(todos.data.items);
              return (
                <>
                  <span className={todoStyles.count}>{C.todoProgress(completed, total)}</span>
                  <span className={todoStyles.bar} aria-hidden="true">
                    <span className={todoStyles.barFill} style={{ width: `${percent}%` }} />
                  </span>
                </>
              );
            })()}
        </div>
        {todos.isPending ? (
          <p>{COMMON_COPY.loading}</p>
        ) : todos.isError ? (
          <ErrorState error={todos.error} onRetry={() => void todos.refetch()} />
        ) : !todos.data.items.length ? (
          <p className="hint">{C.emptyTodo}</p>
        ) : (
          <TodoItems items={todos.data.items} running={c.busy} />
        )}
        <h3>{C.related}</h3>
        {related.length > 0 && (
          <section className={s.related} aria-label={C.related}>
            {related.map((item) => (
              <EntityCard key={`${item.kind}:${item.id}`} entity={item} work={item} />
            ))}
          </section>
        )}
        {work.isError && <ErrorState error={work.error} onRetry={() => void work.refetch()} />}
        {work.isSuccess && !related.length && <p className="hint">{C.none}</p>}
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
