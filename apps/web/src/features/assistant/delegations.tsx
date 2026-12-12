import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  DevelopmentRole,
  delegateConversationOp,
  listDelegationsOp,
  listDevelopmentAgentsOp,
  stopDelegationOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { conversationsQuery, useAssistantHistory } from './assistant.queries.ts';
import s from './development.module.css';
import { useAsk } from './use-ask.ts';
import type { DevelopmentConversation } from './workspace-state.ts';
import { inWorkspace, openPanel } from './workspace-state.ts';

function NewJob({
  conversation: c,
  done,
  cancel,
}: {
  conversation: DevelopmentConversation;
  done: () => void;
  cancel: () => void;
}) {
  const projectId = c.workspace.projectId;
  const agents = useQuery({
    queryKey: ['development', 'agents', projectId],
    queryFn: () => callOperation(listDevelopmentAgentsOp, { projectId }),
  });
  const { pages, entries } = useAssistantHistory(c.id);
  const [agentId, select] = useState<string>(DevelopmentRole.Readonly);
  const [goal, setGoal] = useState('');
  const [expected, setExpected] = useState('');
  const [material, setMaterial] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [isolated, setIsolated] = useState(false);
  const [allowWrite, authorize] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const choices = agents.data?.items.filter(
    (a) => a.role !== DevelopmentRole.Build || c.agent?.role === DevelopmentRole.Build,
  );
  const write = choices?.find((a) => a.id === agentId)?.role === DevelopmentRole.Build;
  const submit = useMutation({
    mutationFn: () =>
      callOperation(delegateConversationOp, {
        id: c.id,
        requestId,
        goal,
        expected,
        material,
        agentId,
        isolated: write || isolated,
        allowWrite: write && allowWrite,
        attachmentIds: files,
      }),
    onSuccess: done,
  });
  const messages = entries.filter(
    (e) => e.kind === TranscriptEntryKind.UserMessage || e.kind === TranscriptEntryKind.Text,
  );
  const attachments = new Map(
    messages
      .flatMap((e) => (e.kind === TranscriptEntryKind.UserMessage ? (e.data.attachments ?? []) : []))
      .map((file) => [file.id, file.name]),
  );
  return (
    <div className={s.content}>
      {agents.isError && <ErrorState error={agents.error} />}
      <label>
        {C.goal}
        <textarea className="input" rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} />
      </label>
      <label>
        {C.expected}
        <input className="input" value={expected} onChange={(e) => setExpected(e.target.value)} />
      </label>
      <label>
        {C.role}
        <select
          className="input"
          value={agentId}
          onChange={(e) => {
            select(e.target.value);
            authorize(false);
          }}
        >
          {choices?.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {C.location}
        <select
          className="input"
          value={write || isolated ? 'new' : 'current'}
          disabled={write}
          onChange={(e) => setIsolated(e.target.value === 'new')}
        >
          <option value="current">{C.shared}</option>
          <option value="new">{C.separate}</option>
        </select>
      </label>
      <span className="hint">
        {c.workspace.directory}
        {(write || isolated) && (
          <>
            <br />
            {C.clean}
          </>
        )}
      </span>
      {write && (
        <label>
          <input type="checkbox" checked={allowWrite} onChange={(e) => authorize(e.target.checked)} /> {C.write}
        </label>
      )}
      <label>
        {C.material}
        <textarea className="input" rows={3} value={material} onChange={(e) => setMaterial(e.target.value)} />
      </label>
      {attachments.size > 0 && (
        <div className={s.files}>
          {[...attachments].map(([id, name]) => (
            <label key={id} className={s.row}>
              <input
                type="checkbox"
                checked={files.includes(id)}
                onChange={(e) => setFiles(e.target.checked ? [...files, id] : files.filter((f) => f !== id))}
              />
              {name}
            </label>
          ))}
        </div>
      )}
      <details className={s.block}>
        <summary>{C.pick}</summary>
        {pages.isError && <ErrorState error={pages.error} />}
        {pages.hasNextPage && (
          <Button size="sm" onClick={() => void pages.fetchNextPage()}>
            {C.older}
          </Button>
        )}
        <div className={s.files}>
          {messages.map((m) => (
            <div key={m.seq}>
              <Button
                size="sm"
                variant="ghost"
                title={m.data.text}
                onClick={() => setMaterial([material, m.data.text].filter(Boolean).join('\n\n'))}
              >
                {m.data.text.slice(0, 70)}
              </Button>
            </div>
          ))}
        </div>
      </details>
      {submit.isError && <ErrorState error={submit.error} />}
      <div className={s.row}>
        <Button
          variant="primary"
          pending={submit.isPending}
          disabled={!choices?.length || !goal.trim() || !expected.trim() || (write && !allowWrite)}
          onClick={() => submit.mutate()}
        >
          {C.send}
        </Button>
        <Button onClick={cancel}>{C.close}</Button>
      </div>
    </div>
  );
}
const waiting = (child?: AssistantConversationDTO) =>
  Boolean(child?.pendingPermissions.length || child?.pendingConfirmationIds.length);
function Cards({ conversation: c }: { conversation: DevelopmentConversation }) {
  const [view, set] = useState<'new' | 'list'>();
  const nav = useNavigate();
  const client = useQueryClient();
  const { ask, error, isPending } = useAsk();
  const rows = useQuery(conversationsQuery);
  const chats = new Map(rows.data?.map((row) => [row.id, row]));
  const key = ['delegations', c.id];
  const list = useQuery({ queryKey: key, queryFn: () => callOperation(listDelegationsOp, { id: c.id }) });
  const jobs = list.data?.items ?? [];
  const active = jobs.filter((job) => job.outcome === null);
  const ended = active
    .filter((job) => !chats.get(job.childId)?.busy)
    .map((job) => job.childId)
    .join(',');
  useEffect(() => {
    if (ended) void client.invalidateQueries({ queryKey: ['delegations', c.id] });
  }, [ended, c.id, client]);
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const stop = useMutation({
    mutationFn: (delegationId?: string) => callOperation(stopDelegationOp, { id: c.id, delegationId }),
    onSuccess: refresh,
  });
  const parent = list.data?.parentId;
  function open(id: string) {
    void nav({ to: ROUTES.home, search: { conversation: id } });
  }
  const attention = active.filter((j) => waiting(chats.get(j.childId))).length;
  const failed = jobs.filter(
    (j) => j.outcome === AssistantTurnStatus.Failed || j.outcome === AssistantTurnStatus.TimedOut,
  ).length;
  const close = () => set(undefined);
  return (
    <div className={s.row}>
      {parent && (
        <Button variant="ghost" size="sm" onClick={() => open(parent)}>
          {C.parent}
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={() => set('new')}>
        {C.delegate}
      </Button>
      {jobs.length > 0 && (
        <Button
          size="sm"
          onClick={() => {
            void refresh();
            set('list');
          }}
        >
          {C.jobs(jobs.length, active.length, attention, failed)}
        </Button>
      )}
      {list.isError && <ErrorState error={list.error} />}
      <Dialog
        title={C.delegate}
        description={C.help}
        open={!!view}
        onOpenChange={close}
        footer={
          view === 'list' && (
            <>
              <Button onClick={close}>{C.close}</Button>
              <Button onClick={() => set('new')}>{C.add}</Button>
              {jobs.some((j) => j.outcome === AssistantTurnStatus.Completed) && (
                <Button
                  variant="primary"
                  disabled={c.busy}
                  pending={isPending}
                  onClick={() => ask(C.summaryText, c, close)}
                >
                  {C.summary}
                </Button>
              )}
            </>
          )
        }
      >
        {view === 'new' ? (
          <NewJob
            conversation={c}
            done={() => {
              void refresh();
              set('list');
            }}
            cancel={close}
          />
        ) : (
          <div className={s.content}>
            {active.length > 1 && (
              <Button size="sm" pending={stop.isPending} onClick={() => stop.mutate(undefined)}>
                {C.stopAll}
              </Button>
            )}
            {stop.isError && <ErrorState error={stop.error} />}
            {error && <ErrorState error={error} />}
            {jobs.map((job) => {
              const child = chats.get(job.childId);
              const status = job.outcome
                ? C.state[job.outcome]
                : waiting(child)
                  ? C.waiting
                  : child?.queuePosition
                    ? C.queued(child.queuePosition)
                    : C.state.running;
              return (
                <section key={job.id} className={s.block}>
                  <div className={s.row}>
                    <strong>
                      {job.agent} · {job.goal}
                    </strong>
                    <span>{status}</span>
                  </div>
                  <span>
                    {C.expected} · {job.expected}
                  </span>
                  <span className="hint">{job.directory}</span>
                  {job.problem && <span>{job.problem}</span>}
                  {job.result && <pre className={s.files}>{job.result}</pre>}
                  <div className={s.row}>
                    {job.removed ? (
                      <span>{C.unavailable}</span>
                    ) : (
                      <Button size="sm" onClick={() => open(job.childId)}>
                        {C.open}
                      </Button>
                    )}
                    {!job.outcome && (
                      <Button size="sm" pending={stop.isPending} onClick={() => stop.mutate(job.id)}>
                        {C.stop}
                      </Button>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </Dialog>
    </div>
  );
}
export function Delegations({ conversation }: { conversation: AssistantConversationDTO }) {
  return inWorkspace(conversation) ? <Cards key={conversation.id} conversation={conversation} /> : null;
}

/** 老链接与命中正文的检索均保留子会话原消息，补上实际委派目标与父对话入口。 */
export function DelegationSource({ childId, parentId }: { childId: string; parentId: string }) {
  const list = useQuery({
    queryKey: ['delegations', parentId],
    queryFn: () => callOperation(listDelegationsOp, { id: parentId }),
  });
  const job = list.data?.items.find((job) => job.childId === childId);
  return (
    <section className={s.block} aria-label={SESSION_COPY.child}>
      <div className={s.row}>
        <strong>{SESSION_COPY.child}</strong>
        {job && (
          <span className="ellipsis" title={job.goal}>
            {job.agent} · {job.goal}
          </span>
        )}
        <Link to={ROUTES.home} search={{ conversation: parentId }} onClick={() => openPanel(parentId, 'collaboration')}>
          {SESSION_COPY.parent}
        </Link>
      </div>
      {job && (
        <details>
          <summary>
            {C.expected} · {job.expected}
          </summary>
          <div className="hint">{job.directory}</div>
          {job.problem && <p>{job.problem}</p>}
          {job.result && <pre className={s.files}>{job.result}</pre>}
        </details>
      )}
      {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
    </section>
  );
}
