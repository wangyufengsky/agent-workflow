import {
  type DeckMaterialInput,
  DeckMaterialKind,
  KnowledgeTurnStatus,
  type ProjectDTO,
  TaskDisplayGroup,
} from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Icon, type IconName } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { CODE_SOURCE_COPY } from '../../copy/code-source.ts';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import { knowledgeConversationQuery, knowledgePagesQuery } from '../knowledge/knowledge.queries.ts';
import { taskQuery, tasksQuery } from '../tasks/tasks.queries.ts';
import styles from './ppt.module.css';

/** Characters of the text the user typed in or chose; tasks and conversations are counted by the backend. */
export const typedChars = (materials: readonly DeckMaterialInput[]) =>
  materials.reduce(
    (sum, m) => sum + (m.kind === DeckMaterialKind.Text || m.kind === DeckMaterialKind.File ? m.content.length : 0),
    0,
  );

/** Tasks with a result to make a PPT of (23 §2.3). */
const WITH_RESULT: readonly string[] = [TaskDisplayGroup.Review, TaskDisplayGroup.Completed];
/** Files read as text in the renderer; the backend takes no uploads (D95 ④). */
const TEXT_FILES =
  '.md,.markdown,.txt,.csv,.json,.yaml,.yml,.xml,.html,.ts,.tsx,.js,.jsx,.java,.kt,.go,.py,.rs,.sql,.sh';

type Adding = 'task' | 'knowledge' | 'text' | 'web' | null;

const KIND_ICON: Record<DeckMaterialKind, IconName> = {
  [DeckMaterialKind.Text]: 'file',
  [DeckMaterialKind.File]: 'file',
  [DeckMaterialKind.Task]: 'list',
  [DeckMaterialKind.Artifact]: 'file',
  [DeckMaterialKind.Knowledge]: 'book',
  [DeckMaterialKind.Web]: 'external',
  [DeckMaterialKind.Design]: 'layers',
  [DeckMaterialKind.GitReview]: 'git',
};

/** The material's name: a task or conversation is looked up for its title. */
function MaterialTitle({ material, linkedTitle }: { material: DeckMaterialInput; linkedTitle: string | undefined }) {
  const fromTask = material.kind === DeckMaterialKind.Task || material.kind === DeckMaterialKind.Artifact;
  const task = useQuery({
    ...taskQuery(fromTask ? material.taskId : ''),
    enabled: fromTask,
  });
  const conversation = useQuery({
    ...knowledgeConversationQuery(material.kind === DeckMaterialKind.Knowledge ? material.conversationId : ''),
    enabled: material.kind === DeckMaterialKind.Knowledge,
  });
  switch (material.kind) {
    case DeckMaterialKind.Text:
      return <>{material.content.trim().split('\n')[0]}</>;
    case DeckMaterialKind.File:
      return <>{material.title}</>;
    case DeckMaterialKind.Task:
      return <>{task.data === undefined ? '…' : `${task.data.key} · ${task.data.title}`}</>;
    case DeckMaterialKind.Artifact: {
      const version = task.data?.artifact?.versions.find(({ id }) => id === material.artifactVersionId);
      if (task.isPending) return <>…</>;
      return (
        <>{version === undefined ? C.artifactMissing : `${task.data?.key} · ${version.name} · v${version.number}`}</>
      );
    }
    case DeckMaterialKind.Knowledge:
      return <>{conversation.data?.title ?? '…'}</>;
    case DeckMaterialKind.Web:
      return <>{material.url}</>;
    case DeckMaterialKind.Design:
    case DeckMaterialKind.GitReview:
      return <>{linkedTitle ?? '…'}</>;
  }
}

function TaskPicker({ projectId, onPick }: { projectId: string; onPick(taskId: string): void }) {
  const tasks = (useQuery(tasksQuery({ projectId })).data ?? []).filter((t) => WITH_RESULT.includes(t.displayGroup));
  if (tasks.length === 0) return <p className="hint">{C.noTasks}</p>;
  return (
    <select className="select" aria-label={C.pickTask} value="" onChange={(e) => onPick(e.target.value)}>
      <option value="">{C.pickTask}</option>
      {tasks.map((t) => (
        <option key={t.id} value={t.id}>
          {t.key} · {t.title}
        </option>
      ))}
    </select>
  );
}

function KnowledgePicker({ projectId, onPick }: { projectId: string; onPick(conversationId: string): void }) {
  const pages = useInfiniteQuery(knowledgePagesQuery({ projectId }));
  const conversations = (pages.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (c) => c.latest.status === KnowledgeTurnStatus.Answered,
  );
  if (conversations.length === 0) return <p className="hint">{C.noKnowledge}</p>;
  return (
    <select className="select" aria-label={C.pickKnowledge} value="" onChange={(e) => onPick(e.target.value)}>
      <option value="">{C.pickKnowledge}</option>
      {conversations.map((c) => (
        <option key={c.id} value={c.id}>
          {c.title}
        </option>
      ))}
    </select>
  );
}

function TextAdder({ onAdd, onCancel }: { onAdd(material: DeckMaterialInput): void; onCancel(): void }) {
  const [text, setText] = useState('');
  return (
    <div className={styles.adder}>
      <textarea
        className="textarea"
        rows={5}
        aria-label={C.pasteTitle}
        placeholder={C.pastePlaceholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="row">
        <label className="btn ghost sm">
          <Icon name="file" size="sm" />
          {C.pickFile}
          <input
            className="sr"
            type="file"
            accept={TEXT_FILES}
            multiple
            onChange={(e) => {
              for (const file of e.target.files ?? []) {
                void file.text().then((content) => onAdd({ kind: DeckMaterialKind.File, title: file.name, content }));
              }
            }}
          />
        </label>
        <span className="hint grow">{C.fileHint}</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {C.cancel}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={text.trim() === ''}
          onClick={() => onAdd({ kind: DeckMaterialKind.Text, content: text })}
        >
          {C.add}
        </Button>
      </div>
    </div>
  );
}

/** A web page's address; the backend reads it when the PPT is created (29 §2.8). */
function WebAdder({ onAdd, onCancel }: { onAdd(material: DeckMaterialInput): void; onCancel(): void }) {
  const [url, setUrl] = useState('');
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
  // Inside the page's form: Enter adds the page instead of submitting the PPT.
  const submit = () => {
    if (valid) onAdd({ kind: DeckMaterialKind.Web, url: url.trim() });
  };
  return (
    <div className={styles.adder}>
      <input
        className="input"
        type="url"
        aria-label={C.webAddress}
        placeholder={C.webPlaceholder}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          submit();
        }}
      />
      <div className="row">
        <span className="hint grow">{C.webHint}</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {C.cancel}
        </Button>
        <Button size="sm" variant="primary" disabled={!valid} onClick={submit}>
          {C.add}
        </Button>
      </div>
    </div>
  );
}

/**
 * The PPT's material (23 §2.3): a project whose code the AI may read, task results, knowledge conversations of that
 * project, pasted text, text files and web pages. Material from a project fixes the project.
 */
export function MaterialsPicker({
  projects,
  projectId,
  projectNotice,
  materials,
  onProject,
  onChange,
  linkedTitle,
  comparison,
}: {
  projects: readonly ProjectDTO[];
  projectId: string | null;
  projectNotice?: string | undefined;
  materials: readonly DeckMaterialInput[];
  onProject(projectId: string | null): void;
  onChange(materials: DeckMaterialInput[]): void;
  linkedTitle: string | undefined;
  comparison: boolean;
}) {
  const project = projects.find((p) => p.id === projectId);
  const projectLocked = materials.some(
    (m) =>
      m.kind === DeckMaterialKind.Task ||
      m.kind === DeckMaterialKind.Artifact ||
      m.kind === DeckMaterialKind.Knowledge ||
      m.kind === DeckMaterialKind.Design ||
      m.kind === DeckMaterialKind.GitReview,
  );
  const [adding, setAdding] = useState<Adding>(null);
  const add = (material: DeckMaterialInput) => {
    onChange([...materials, material]);
    setAdding(null);
  };
  const toggle = (next: Exclude<Adding, null>) => setAdding(adding === next ? null : next);
  return (
    <div className="field">
      <span className="label">{C.materials}</span>
      <div className={styles.materialBar}>
        <select
          className="select"
          aria-label={C.addProject}
          value={projectId ?? ''}
          disabled={projectLocked}
          title={projectLocked ? C.projectLocked : undefined}
          onChange={(e) => onProject(e.target.value === '' ? null : e.target.value)}
        >
          <option value="">{projectId === null && projectNotice ? projectNotice : C.noProject}</option>
          {projectId !== null && !project && (
            <option value={projectId} disabled>
              {projectNotice ?? CODE_SOURCE_COPY.unavailable}
            </option>
          )}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <Button size="sm" icon="list" disabled={!project} onClick={() => toggle('task')}>
          {C.addTask}
        </Button>
        <Button size="sm" icon="book" disabled={!project} onClick={() => toggle('knowledge')}>
          {C.addKnowledge}
        </Button>
        <Button size="sm" icon="file" onClick={() => toggle('text')}>
          {C.addText}
        </Button>
        <Button size="sm" icon="external" onClick={() => toggle('web')}>
          {C.addWeb}
        </Button>
      </div>
      {adding === 'task' && project && (
        <TaskPicker projectId={project.id} onPick={(taskId) => add({ kind: DeckMaterialKind.Task, taskId })} />
      )}
      {adding === 'knowledge' && project && (
        <KnowledgePicker
          projectId={project.id}
          onPick={(conversationId) => add({ kind: DeckMaterialKind.Knowledge, conversationId })}
        />
      )}
      {adding === 'text' && <TextAdder onAdd={add} onCancel={() => setAdding(null)} />}
      {adding === 'web' && <WebAdder onAdd={add} onCancel={() => setAdding(null)} />}
      {(project || materials.length > 0) && (
        <ul className={styles.materials} aria-label={C.materials}>
          {project && (
            <li className={styles.material}>
              <Icon name="folder" size="sm" />
              <span className="ellipsis">{project.name}</span>
              <span className="hint">{C.projectCode}</span>
            </li>
          )}
          {materials.map((material, i) => {
            const kindLabel =
              material.kind === DeckMaterialKind.GitReview && comparison
                ? C.compareMaterial
                : C.materialKind[material.kind];
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 素材按位置删除，允许多份相同素材。
              <li key={i} className={styles.material}>
                <Icon name={KIND_ICON[material.kind]} size="sm" />
                <span className="ellipsis">
                  <MaterialTitle material={material} linkedTitle={linkedTitle} />
                </span>
                <span className="hint">{kindLabel}</span>
                <IconButton
                  icon="x"
                  label={C.remove(kindLabel)}
                  onClick={() => onChange(materials.filter((_, j) => j !== i))}
                />
              </li>
            );
          })}
        </ul>
      )}
      <span className="hint">{C.materialsHint}</span>
    </div>
  );
}
