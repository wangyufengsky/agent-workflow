import { EntityKind, NodeStatus, STATUS_TONE, TaskStatus } from '@aw/shared';
import { ENTITY_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { TASK_COPY } from '../../copy/tasks.ts';
import { TaskBadge } from '../tasks/task-badge.tsx';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { type InlineLink, LinkCard } from './link-card.tsx';

const FINISHED_STEP: readonly NodeStatus[] = [NodeStatus.Done, NodeStatus.Skipped];

export function TaskLinkCard({ link, id, nodeId }: { link: InlineLink; id: string; nodeId?: string | undefined }) {
  return (
    <LinkCard
      link={link}
      query={taskQuery(id)}
      position={{ kind: EntityKind.Task, id, nodeId }}
      describe={(task) => {
        const node = nodeId && task.nodes.find((step) => step.id === nodeId);
        const total = task.nodes.length;
        const done = task.nodes.filter((step) => FINISHED_STEP.includes(step.status)).length;
        return {
          badge: (
            <TaskBadge
              group={task.displayGroup}
              archived={task.archivedAt !== null}
              label={task.status === TaskStatus.Draft ? COLLABORATION_COPY.draft : undefined}
            />
          ),
          title: task.title,
          key: task.key,
          meta: `${task.project.name} · ${task.workflow.name}`,
          detail: node ? ENTITY_COPY.step(node.title) : undefined,
          progress: {
            done,
            total,
            label: TASK_COPY.stepsDone(done, total),
            tone: STATUS_TONE.taskDisplay[task.displayGroup],
          },
        };
      }}
    />
  );
}
