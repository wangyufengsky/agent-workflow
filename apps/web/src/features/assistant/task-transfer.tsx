import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  DevelopmentRole,
  EntityKind,
  InboxKind,
  InboxStatus,
  TranscriptEntryKind as Kind,
  type ProjectDTO,
  type SkillRef,
  type TranscriptEntry,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { HomeComposer } from '../home/home-composer.tsx';
import { inboxQuery } from '../inbox/inbox.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { skillsQuery } from '../skills/skills.queries.ts';
import { useAssistantHistory } from './assistant.queries.ts';
import { Delegations } from './delegations.tsx';
import { EntityCard } from './entity-card.tsx';
import { SourceEntry } from './source-entry.tsx';
import s from './task-transfer.module.css';
import { transfersQuery } from './task-transfer.queries.ts';
import { closeTransfer, useTransferRequest } from './transfer-request.ts';

type Props = { conversation: AssistantConversationDTO };
function Materials({
  conversation: c,
  projects,
  entries,
  older,
}: {
  conversation: AssistantConversationDTO;
  projects: ProjectDTO[];
  entries: TranscriptEntry[];
  older: React.ReactNode;
}) {
  const [project, setProject] = useState(c.projectId ?? projects[0]?.id ?? '');
  const messages = entries.filter((e) => e.kind === Kind.UserMessage || e.kind === Kind.Text);
  const users = messages.filter((e) => e.kind === Kind.UserMessage);
  const last = users.at(-1);
  const plans = users.filter((e) => e.data.text.startsWith(DEV_COPY.instructions('')));
  const plan =
    c.usage.latest?.agent?.role === DevelopmentRole.Plan && c.usage.latest.status === AssistantTurnStatus.Completed
      ? messages.at(-1)
      : plans.at(-1);
  const skills = new Map<string, SkillRef>();
  const attachments = new Map<string, { id: string; name: string }>();
  for (const e of users) {
    for (const item of e.data.skills ?? []) skills.set(item.id, item);
    for (const file of e.data.attachments ?? []) attachments.set(file.id, file);
  }
  const [chosen, setChosen] = useState([...skills.values()]);
  const library = useQuery({ ...skillsQuery, enabled: skills.size > 0 });
  const anchor = last ?? messages.at(-1);
  if (!anchor) return <p>{C.empty}</p>;
  if (!projects.length) return <p>{C.noProject}</p>;
  const text =
    [last?.data.text, plan !== last ? plan?.data.text : undefined].filter(Boolean).join('\n\n') || anchor.data.text;
  return (
    <div className={s.sheet}>
      {skills.size > 0 && (
        <div className={s.section}>
          <strong>{C.skills}</strong>
          {library.isError && <ErrorState error={library.error} />}
          {[...skills.values()].map((item) => {
            const current = library.data?.find((v) => v.id === item.id);
            const keep = chosen.filter((v) => v.id !== item.id);
            const selected = chosen.find((v) => v.id === item.id);
            const show = selected ?? item;
            return (
              <div className={s.row} key={item.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={!!selected}
                    onChange={(e) => setChosen(e.target.checked ? [...keep, item] : keep)}
                  />
                  {show.name} · v{show.version}
                </label>
                {selected && current && current.version !== selected.version && (
                  <>
                    <span className="hint">{C.stale}</span>
                    <Button
                      size="sm"
                      onClick={() =>
                        setChosen([...keep, { id: item.id, name: current.name, version: current.version }])
                      }
                    >
                      {C.latest} · v{current.version}
                    </Button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
      <HomeComposer
        conversation={undefined}
        projects={projects}
        projectId={project}
        onProjectChange={setProject}
        assistantProjectId={null}
        onAssistantProjectChange={setProjectFromChat}
        initialWorkflowKey="bugfix"
        initialRequirement={text}
        initialBrowserTest={undefined}
        initialFunctionalTest={undefined}
        initialFunctionalTestAttachmentIds={undefined}
        docked={false}
        transfer={{
          conversation: c,
          seq: anchor.seq,
          skills: chosen,
          attachments: [...attachments.values()],
          messages: messages.map((e) => ({
            seq: e.seq,
            text: e.data.text,
            author: e.kind === Kind.UserMessage ? C.you : C.ai,
          })),
          older,
        }}
      />
    </div>
  );
  function setProjectFromChat(id: string | null) {
    if (id) setProject(id);
  }
}
function TransferSheet({ conversation: c }: Props) {
  const { pages, entries } = useAssistantHistory(c.id);
  const projects = useQuery(projectsQuery);
  if (pages.isError || projects.isError) return <ErrorState error={pages.error ?? projects.error} />;
  if (pages.isPending || projects.isPending) return <progress />;
  return (
    <Materials
      conversation={c}
      projects={projects.data}
      entries={entries}
      older={
        pages.hasNextPage && (
          <Button pending={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            {C.previous}
          </Button>
        )
      }
    />
  );
}
function TaskCards({ conversation: c }: Props) {
  const links = useQuery(transfersQuery);
  const tasks = links.data?.filter((t) => t.conversationId === c.id) ?? [];
  const questions = useQuery({ ...inboxQuery({ status: InboxStatus.Open }), enabled: tasks.length > 0 });
  if (links.isError || questions.isError) return <ErrorState error={links.error ?? questions.error} />;
  if (!tasks.length) return null;
  return (
    <details open>
      <summary>
        {C.links} · {tasks.length}
      </summary>
      {tasks.map((t) => (
        <div key={t.taskId}>
          <EntityCard entity={{ kind: EntityKind.Task, id: t.taskId, title: t.title }} />
          {questions.data?.map(
            (q) =>
              q.kind === InboxKind.Question &&
              q.taskId === t.taskId &&
              q.nodeId && (
                <div key={q.id} className={s.row}>
                  {q.title}
                  <SourceEntry source={{ kind: 'question', id: t.taskId, nodeId: q.nodeId, questionId: q.id }} />
                </div>
              ),
          )}
        </div>
      ))}
    </details>
  );
}
export function TaskTransfer({ conversation }: Props) {
  const open = useTransferRequest((s) => s.id === conversation.id);
  return (
    <div className={s.bar}>
      <Button size="sm" onClick={() => useTransferRequest.setState({ id: conversation.id })}>
        {C.action}
      </Button>
      {conversation.workspace && <Delegations conversation={conversation} />}
      <TaskCards conversation={conversation} />
      {open && <TransferDialog conversation={conversation} close={() => closeTransfer(conversation.id)} />}
    </div>
  );
}
function TransferDialog({ conversation, close }: Props & { close: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={close}
      title={C.action}
      description={C.help}
      footer={<Button onClick={close}>{C.cancel}</Button>}
    >
      <TransferSheet conversation={conversation} />
    </Dialog>
  );
}
