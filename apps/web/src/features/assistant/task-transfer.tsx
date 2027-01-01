import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  DevelopmentRole,
  hostSkillName,
  TranscriptEntryKind as Kind,
  type ProjectDTO,
  type SkillRef,
  type TranscriptEntry,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { useSkillDraft } from '../../state/use-text-draft.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { HomeComposer } from '../home/home-composer.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { skillsQuery } from '../skills/skills.queries.ts';
import { useAssistantHistory } from './assistant.queries.ts';
import s from './task-transfer.module.css';
import type { TransferDraft } from './transfer-fields.tsx';

type Props = Pick<TransferDraft, 'conversation' | 'seq' | 'ensureConversation' | 'started'> & {
  projectId: string | null;
  text: string;
  close: () => void;
};
type SheetProps = Props & { projects: ProjectDTO[] };

function Materials({
  conversation: c,
  projects,
  entries,
  older,
  projectId,
  text: sourceText,
  seq,
  ensureConversation,
  started,
  close,
}: SheetProps & {
  entries: TranscriptEntry[];
  older: React.ReactNode;
}) {
  const [project, setProject] = useState(projectId ?? projects[0]?.id ?? '');
  const draftId = c?.id ?? 'new:' + (projectId ?? '');
  // 表单打开后固定草稿归属。首次转交的历史事件可能比提交回执更早到达。
  const [draftKey] = useState(() => (entries.length === 0 && seq === undefined ? `task:${draftId}` : undefined));
  const draftFiles = useAttachmentDraft(0, draftId);
  const [draftSkills] = useSkillDraft(draftId);
  const messages = entries.filter((e) => e.kind === Kind.UserMessage || e.kind === Kind.Text);
  const users = messages.filter((e) => e.kind === Kind.UserMessage);
  const last = users.at(-1);
  const plans = users.filter((e) => e.data.text.startsWith(DEV_COPY.instructions('')));
  const plan =
    c?.usage.latest?.agent?.role === DevelopmentRole.Plan && c.usage.latest.status === AssistantTurnStatus.Completed
      ? messages.at(-1)
      : plans.at(-1);
  const skills = new Map<string, SkillRef>();
  const attachments = new Map<string, { id: string; name: string }>();
  for (const e of users) {
    for (const item of e.data.skills ?? []) if (!hostSkillName(item.id)) skills.set(item.id, item);
    for (const file of e.data.attachments ?? []) attachments.set(file.id, file);
  }
  const library = useQuery({ ...skillsQuery, enabled: skills.size > 0 || draftSkills.length > 0 });
  // 指定回复按当轮快照，输入中有草稿就只取草稿。整段讨论交接沿用已加载的资料和计划。
  const draft = seq === undefined && !!(sourceText || draftFiles.items.length || draftSkills.length);
  const turn = seq === undefined ? undefined : users.findLast((e) => e.seq <= seq);
  const files = draft
    ? draftFiles.items.flatMap((file) => (file.state === 'ready' ? [file.attachment] : []))
    : seq === undefined
      ? [...attachments.values()]
      : (turn?.data.attachments ?? []);
  const defaults = draft
    ? (library.data ?? [])
        .filter((skill) => draftSkills.includes(skill.id))
        .map(({ id, name, version }) => ({ id, name, version }))
    : seq === undefined
      ? [...skills.values()]
      : (turn?.data.skills ?? []).filter((item) => !hostSkillName(item.id));
  for (const file of files) attachments.set(file.id, file);
  for (const item of defaults) skills.set(item.id, item);
  const [selection, setChosen] = useState<SkillRef[]>();
  const chosen = selection ?? defaults;
  const anchor = last ?? messages.at(-1);
  if (!projects.length)
    return (
      <Link to={ROUTES.projects} onClick={close}>
        {C.noProject}
      </Link>
    );
  const text =
    draft || seq !== undefined
      ? sourceText
      : [last?.data.text, plan !== last ? plan?.data.text : undefined].filter(Boolean).join('\n\n') ||
        anchor?.data.text ||
        '';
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
          draftKey,
          seq: seq ?? (draft ? undefined : anchor?.seq),
          ensureConversation,
          started,
          skills: chosen,
          initialAttachmentIds: files.map((file) => file.id),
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

function TransferSheet(props: SheetProps & { conversation: AssistantConversationDTO }) {
  const { pages, entries } = useAssistantHistory(props.conversation.id);
  // 弹窗有独立的历史游标。按完整轮次向前读到目标页，再初始化可编辑的需求与已选资料。
  const { seq } = props;
  const { fetchNextPage, isFetching, isError } = pages;
  const missing =
    seq !== undefined && pages.hasNextPage && !entries.some((e) => e.kind === Kind.UserMessage && e.seq <= seq);
  useEffect(() => {
    if (missing && !isFetching && !isError) void fetchNextPage();
  }, [missing, isFetching, isError, fetchNextPage]);
  if (pages.isError) return <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />;
  if (pages.isPending || missing) return <progress />;
  return (
    <Materials
      {...props}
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

export function TransferDialog(props: Props) {
  const projects = useQuery(projectsQuery);
  const { close, conversation } = props;
  return (
    <Dialog
      open
      onOpenChange={close}
      title={C.action}
      description={C.help}
      footer={<Button onClick={close}>{C.cancel}</Button>}
    >
      {projects.isError ? (
        <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />
      ) : projects.isPending ? (
        <progress />
      ) : conversation ? (
        <TransferSheet {...props} projects={projects.data} conversation={conversation} />
      ) : (
        <Materials {...props} projects={projects.data} entries={[]} older={null} />
      )}
    </Dialog>
  );
}
