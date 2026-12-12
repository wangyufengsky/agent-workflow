import {
  type AssistantConversationDTO,
  cancelSkillGenerationOp,
  generateSkillOp,
  type SkillGenerationRequest,
  skillMaterial,
  type TaskDetailDTO,
  TranscriptEntryKind,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { GENERATE_COPY as C } from '../../copy/skill-generation.ts';
import { SKILLS_COPY } from '../../copy/skills.ts';
import { useAssistantHistory } from '../assistant/assistant.queries.ts';
import { SkillEditor } from './skill-editor.tsx';
import styles from './skills.module.css';
import { skillsQuery } from './skills.queries.ts';

type Choice = { key: string; title: string; text: string };
type Input = {
  choices: Choice[];
  projectId: string | null;
  close(): void;
  children?: ReactNode;
};
function Generate({ choices, projectId, close, children }: Input) {
  const [selected, select] = useState<Record<string, string>>({});
  const [instruction, describe] = useState('');
  const [local, scope] = useState(false);
  const [stopped, showStopped] = useState(false);
  const active = useRef<string | undefined>(undefined);
  const library = useQuery(skillsQuery);
  const navigate = useNavigate();
  const materials = Object.values(selected)
    .map((value) => skillMaterial(value).trim())
    .filter(Boolean);
  const generation = useMutation({
    mutationFn: (request: SkillGenerationRequest) => callOperation(generateSkillOp, request),
    onSettled: (_draft, _error, request) => {
      if (active.current === request.requestId) active.current = undefined;
    },
  });
  const cancel = useMutation({
    mutationFn: (requestId: string) => callOperation(cancelSkillGenerationOp, { requestId }),
    onSuccess: () => {
      generation.reset();
      showStopped(true);
    },
  });
  function stop() {
    if (active.current) cancel.mutate(active.current);
    else close();
  }
  function start() {
    showStopped(false);
    cancel.reset();
    active.current = crypto.randomUUID();
    generation.mutate({ requestId: active.current, materials, instruction: skillMaterial(instruction) });
  }
  if (generation.data && library.data)
    return (
      <SkillEditor
        draft={{
          ...generation.data,
          projectId: local && projectId ? projectId : undefined,
          title: SKILLS_COPY.draft,
          assistant: true,
        }}
        library={library.data}
        onClose={close}
        onSaved={() => void navigate({ to: ROUTES.skills })}
      />
    );
  return (
    <Dialog
      open
      onOpenChange={stop}
      title={C.title}
      description={C.hint}
      footer={
        <>
          <span className="hint grow">{C.counted(materials.length)}</span>
          <Button onClick={stop} pending={cancel.isPending}>
            {generation.isPending ? C.stop : COMMON_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            onClick={start}
            pending={generation.isPending}
            disabled={!materials.length || !library.data || cancel.isPending}
          >
            {C.start}
          </Button>
        </>
      }
    >
      <div className="col">
        {children}
        {!choices.length && !children && <p>{C.none}</p>}
        {choices.map(({ key, title, text }) => {
          const checked = selected[key] !== undefined;
          const value = skillMaterial(text);
          return (
            <div key={key} className={styles.material}>
              <label>
                <input
                  type="checkbox"
                  disabled={generation.isPending}
                  checked={checked}
                  onChange={(e) => {
                    const next = { ...selected };
                    if (e.target.checked) next[key] = value;
                    else delete next[key];
                    select(next);
                  }}
                />
                {title}
              </label>
              {checked ? (
                <textarea
                  className="input"
                  rows={4}
                  disabled={generation.isPending}
                  value={selected[key]}
                  aria-label={title}
                  onChange={(e) => select({ ...selected, [key]: e.target.value })}
                />
              ) : (
                <div className="ellipsis hint">{value}</div>
              )}
            </div>
          );
        })}
        <label className="field">
          {C.instruction}
          <textarea
            className="input"
            rows={3}
            disabled={generation.isPending}
            placeholder={C.placeholder}
            value={instruction}
            onChange={(e) => describe(e.target.value)}
          />
        </label>
        {projectId && (
          <label>
            <input
              type="checkbox"
              disabled={generation.isPending}
              checked={local}
              onChange={(e) => scope(e.target.checked)}
            />
            {C.private}
          </label>
        )}
        <details>
          <summary>{C.review}</summary>
          <pre className={styles.transmission}>{[...materials, skillMaterial(instruction)].join('\n\n')}</pre>
        </details>
        <span className="hint">
          {C.preview} {C.nameHint}
        </span>
        {stopped && <p role="status">{C.cancelled}</p>}
        {library.isError && <ErrorState error={library.error} onRetry={() => void library.refetch()} />}
        {generation.isError && !cancel.isPending && <ErrorState error={generation.error} />}
        {cancel.isError && <ErrorState error={cancel.error} />}
      </div>
    </Dialog>
  );
}
function FromConversation({ conversation, close }: { conversation: AssistantConversationDTO; close(): void }) {
  const { entries, pages } = useAssistantHistory(conversation.id);
  const choices: Choice[] = [];
  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.UserMessage || entry.kind === TranscriptEntryKind.Text)
      choices.push({
        key: String(entry.seq),
        title: entry.kind === TranscriptEntryKind.UserMessage ? C.user : C.assistant,
        text: entry.data.text,
      });
  }
  return (
    <Generate choices={choices} projectId={conversation.projectId} close={close}>
      {pages.isPending && COMMON_COPY.loading}
      {pages.isError && <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />}
      {pages.hasNextPage && (
        <Button onClick={() => void pages.fetchNextPage()} pending={pages.isFetchingNextPage}>
          {C.older}
        </Button>
      )}
      {pages.isSuccess && !choices.length && <p>{C.none}</p>}
    </Generate>
  );
}
function FromTask({ task, close }: { task: TaskDetailDTO; close(): void }) {
  const choices = [{ key: 'requirement', title: C.requirement, text: task.requirement }];
  if (task.plan)
    for (const node of task.plan.graph.nodes)
      choices.push({ key: `plan-${node.key}`, title: `${C.plan} · ${node.title}`, text: node.instructions });
  if (task.result) choices.push({ key: 'result', title: C.result, text: task.result.summary });
  if (task.proposal?.text) choices.push({ key: 'proposal', title: C.proposal, text: task.proposal.text });
  if (task.codeReview?.summary) choices.push({ key: 'review', title: C.summary, text: task.codeReview.summary });
  for (const node of task.nodes)
    if (node.resultSummary) choices.push({ key: node.id, title: node.title, text: node.resultSummary });
  return <Generate choices={choices} projectId={task.project.id} close={close} />;
}
type Props =
  | { conversation: AssistantConversationDTO; menu: RefObject<HTMLDivElement | null>; menuClass: string | undefined }
  | { task: TaskDetailDTO };
export function SkillGenerator(input: Props) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  if ('task' in input)
    return (
      <>
        <Button variant="ghost" size="sm" icon="sparkle" onClick={() => setOpen(true)}>
          {C.title}
        </Button>
        {open && <FromTask task={input.task} close={close} />}
      </>
    );
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className={input.menuClass}
        onClick={() => {
          input.menu.current?.hidePopover();
          setOpen(true);
        }}
      >
        <Icon name="sparkle" size="sm" />
        {C.title}
      </button>
      {open && <FromConversation conversation={input.conversation} close={close} />}
    </>
  );
}
