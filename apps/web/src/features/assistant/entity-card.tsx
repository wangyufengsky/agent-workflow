import {
  type BusinessWork,
  type CollaborationDTO,
  EntityKind,
  type EntityRef,
  ErrorCode,
  NodeStatus,
  STATUS_TONE,
  type TaskDetailDTO,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ENTITY_ROUTES } from '../../app/entity-routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { ENTITY_COPY as C } from '../../copy/assistant.ts';
import { BATCHES_COPY } from '../../copy/batches.ts';
import { DESIGN_STATUS_LABEL } from '../../copy/designs.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { INITIATIVE_STATUS_LABEL, INITIATIVES_COPY } from '../../copy/initiatives.ts';
import { frequencyText } from '../../copy/schedules.ts';
import { batchQuery } from '../batches/batches.queries.ts';
import { dbConnectionsQuery } from '../databases/databases.queries.ts';
import { designQuery } from '../designs/designs.queries.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { isActiveReview, ReviewBadge } from '../git/git-parts.tsx';
import { ReviewPermissionPicker } from '../git/review-permission-picker.tsx';
import { initiativeQuery } from '../initiatives/initiatives.queries.ts';
import { projectQuery } from '../projects/projects.queries.ts';
import { scheduleQuery } from '../schedules/schedules.queries.ts';
import { rolesQuery, taskQuery, workflowsQuery } from '../tasks/tasks.queries.ts';
import styles from './cards.module.css';
import { problemOf, progressOf } from './collaboration-status.ts';
import { QuoteButton } from './conversation-references.tsx';
import { byDetail, byList, type Presence } from './entity-presence.ts';
import { followAssistant } from './handoff.ts';
import { DeckResult, KnowledgeResult } from './material-result.tsx';
import { TaskResult } from './task-result.tsx';
import { WorkMenu } from './work-menu.tsx';
import { useOpenWork } from './work-navigation.ts';

function Shell({
  entity,
  presence,
  work,
  task,
}: {
  entity: EntityRef;
  presence: Presence;
  work?: BusinessWork;
  task?: TaskDetailDTO | undefined;
}) {
  const navigate = useNavigate();
  const route = ENTITY_ROUTES[entity.kind];
  const open = () => followAssistant(() => route.open(navigate, entity.id));
  const deleted = presence.state === 'deleted';
  if (task && presence.state === 'present')
    return (
      <TaskResult
        task={{
          id: task.id,
          key: task.key,
          title: task.title,
          status: task.status,
          stage: task.currentStep,
          total: task.nodes.length,
          done: task.nodes.filter((n) => n.status === NodeStatus.Done).length,
          questions: [],
          inboxIds: [],
        }}
        open={open}
        menu={
          <QuoteButton
            citation={{ kind: 'card', text: [task.key, task.title, task.result?.summary].filter(Boolean).join('\n') }}
          />
        }
        problem={task.failure && ERROR_COPY[task.failure.code]}
      />
    );
  return (
    <section
      className={`${styles.card} ${styles.linkCard}`}
      data-deleted={deleted || undefined}
      aria-label={`${C.kind[entity.kind]}：${entity.title}`}
      data-testid="entity-card"
    >
      <div className={styles.cardHead}>
        <span className={styles.tile} data-tone="accent" aria-hidden="true">
          <Icon name={route.icon} size="sm" />
        </span>
        <span className={styles.cardHeading}>
          <span className={styles.eyebrow}>{C.kind[entity.kind]}</span>
          <span className={`${styles.cardTitle} ellipsis`}>{entity.title}</span>
        </span>
        {deleted ? <span className={styles.chip}>{C.deleted}</span> : presence.state === 'present' && presence.status}
        <Button size="sm" disabled={deleted} onClick={open}>
          {C.open}
        </Button>
        {work ? (
          <WorkMenu card item={work} />
        ) : (
          !deleted && <QuoteButton citation={{ kind: 'card', text: `${C.kind[entity.kind]} · ${entity.title}` }} />
        )}
      </div>
      {presence.state === 'error' && <ErrorState error={presence.error} />}
    </section>
  );
}

function TaskCard({ entity }: { entity: EntityRef }) {
  // `task.updated` keeps this query current, so the status follows the task as it runs.
  const query = useQuery(taskQuery(entity.id));
  return <Shell entity={entity} task={query.data} presence={byDetail(query, ErrorCode.TaskNotFound)} />;
}

function ProjectCard({ entity }: { entity: EntityRef }) {
  return <Shell entity={entity} presence={byDetail(useQuery(projectQuery(entity.id)), ErrorCode.ProjectNotFound)} />;
}

function WorkflowCard({ entity }: { entity: EntityRef }) {
  return <Shell entity={entity} presence={byList(useQuery(workflowsQuery), (w) => w.key === entity.id)} />;
}

function RoleCard({ entity }: { entity: EntityRef }) {
  return <Shell entity={entity} presence={byList(useQuery(rolesQuery), (r) => r.id === entity.id)} />;
}

function DbConnectionCard({ entity }: { entity: EntityRef }) {
  return <Shell entity={entity} presence={byList(useQuery(dbConnectionsQuery), (c) => c.id === entity.id)} />;
}

function BatchEntityCard({ entity }: { entity: EntityRef }) {
  // Under the task lists' cache prefix: `task.updated` keeps the progress current (20 §4).
  const query = useQuery(batchQuery(entity.id));
  const status =
    query.data === undefined ? undefined : (
      <span className="hint">
        {query.data.ended === query.data.total
          ? BATCHES_COPY.allFinished
          : BATCHES_COPY.progress(query.data.ended, query.data.total)}
      </span>
    );
  return <Shell entity={entity} presence={byDetail(query, ErrorCode.BatchNotFound, status)} />;
}

function InitiativeEntityCard({ entity }: { entity: EntityRef }) {
  // Under the task lists' cache prefix: its work packages' tasks keep it current (34 §6).
  const query = useQuery(initiativeQuery(entity.id));
  const status =
    query.data === undefined ? undefined : (
      <StatusBadge
        tone={STATUS_TONE.initiative[query.data.status]}
        label={`${INITIATIVE_STATUS_LABEL[query.data.status]} · ${INITIATIVES_COPY.progress(query.data.doneCount, query.data.itemCount)}`}
      />
    );
  return <Shell entity={entity} presence={byDetail(query, ErrorCode.InitiativeNotFound, status)} />;
}

function GitReviewEntityCard({ entity }: { entity: EntityRef }) {
  // `git_review.updated` keeps this query current while the review runs (27 §7.4).
  const query = useQuery(gitReviewQuery(entity.id));
  const status =
    query.data === undefined ? undefined : (
      <>
        <ReviewBadge review={query.data} />
        {isActiveReview(query.data) && <ReviewPermissionPicker review={query.data} />}
      </>
    );
  return <Shell entity={entity} presence={byDetail(query, ErrorCode.GitReviewNotFound, status)} />;
}

function ScheduleEntityCard({ entity }: { entity: EntityRef }) {
  const query = useQuery(scheduleQuery(entity.id));
  const status =
    query.data === undefined ? undefined : <span className="hint">{frequencyText(query.data.frequency)}</span>;
  return <Shell entity={entity} presence={byDetail(query, ErrorCode.ScheduleNotFound, status)} />;
}

function DesignEntityCard({ entity }: { entity: EntityRef }) {
  const query = useQuery(designQuery(entity.id));
  const status =
    query.data === undefined ? undefined : <span className="hint">{DESIGN_STATUS_LABEL[query.data.status]}</span>;
  return <Shell entity={entity} presence={byDetail(query, ErrorCode.DesignNotFound, status)} />;
}

/** 从协作摘要直接呈现任务，未关联的旧消息再按对象 ID 读取详情。 */
export function EntityCard({ entity, work }: { entity: EntityRef; work?: CollaborationDTO | undefined }) {
  const open = useOpenWork();
  if (work?.kind === EntityKind.Task)
    return (
      <TaskResult
        task={work}
        open={(inboxId) => open(work, inboxId ? { inboxId } : {})}
        problem={problemOf(work)}
        menu={<WorkMenu card item={work} />}
      />
    );
  if (
    work &&
    (work.kind === 'design' ||
      work.kind === 'git_review' ||
      work.kind === 'batch' ||
      work.kind === 'initiative' ||
      work.kind === 'schedule')
  )
    return (
      <Shell
        work={work}
        entity={entity}
        presence={{
          state: 'present',
          status: (
            <>
              <span className="hint">{progressOf(work)}</span>
              {work.kind === EntityKind.GitReview && work.attemptId && <ReviewPermissionPicker review={work} />}
            </>
          ),
        }}
      />
    );
  switch (entity.kind) {
    case EntityKind.Task:
      return <TaskCard entity={entity} />;
    case EntityKind.Project:
      return <ProjectCard entity={entity} />;
    case EntityKind.Workflow:
      return <WorkflowCard entity={entity} />;
    case EntityKind.Role:
      return <RoleCard entity={entity} />;
    case EntityKind.DbConnection:
      return <DbConnectionCard entity={entity} />;
    case EntityKind.KnowledgeConversation:
      return <KnowledgeResult entity={entity} work={work?.kind === entity.kind ? work : undefined} />;
    case EntityKind.Batch:
      return <BatchEntityCard entity={entity} />;
    case EntityKind.Design:
      return <DesignEntityCard entity={entity} />;
    case EntityKind.Deck:
      return <DeckResult entity={entity} work={work?.kind === entity.kind ? work : undefined} />;
    case EntityKind.Schedule:
      return <ScheduleEntityCard entity={entity} />;
    case EntityKind.GitReview:
      return <GitReviewEntityCard entity={entity} />;
    case EntityKind.Initiative:
      return <InitiativeEntityCard entity={entity} />;
  }
}
