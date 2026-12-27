import {
  AppError,
  assistantToolName,
  type BusinessReference,
  type BusinessWork,
  EntityKind,
  ErrorCode,
  getBatchOp,
  getDesignOp,
  getGitReviewOp,
  getInitiativeOp,
  getScheduleOp,
  TaskDisplayGroup,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { BatchesService } from '../batches/index.ts';
import type { InitiativesService } from '../initiatives/index.ts';
import type { SchedulesService } from '../schedules/index.ts';
import { denied } from './assistant.collaboration-scope.ts';
import type { collaborationRepo } from './assistant.collaboration-sources.repo.ts';
import { type Sources, sourceContext } from './assistant.source-context.ts';
import { reviewSummaries } from './assistant.specialists.ts';

export type BusinessDeps = Sources & {
  batches: BatchesService;
  initiatives: InitiativesService;
  schedules: SchedulesService;
};

type Source = { conversationId: string; seq: number | null };
type BusinessSources = Record<BusinessWork['kind'], Map<string, Source>>;

export function businessItems(
  deps: BusinessDeps & { db: DbExecutor },
  repo: ReturnType<typeof collaborationRepo>,
  sources: BusinessSources,
) {
  const items: BusinessWork[] = [];
  function origin(kind: BusinessWork['kind'], id: string) {
    const link = sources[kind].get(id);
    if (!link) throw new Error('Missing business source');
    return { ...link, id, problem: null, inboxIds: [] };
  }
  for (const review of reviewSummaries(deps.db, [...sources.git_review.keys()]))
    items.push({ ...origin(review.kind, review.id), ...review });
  if (sources.design.size)
    for (const d of deps.designs.summariesOf([...sources.design.keys()]))
      items.push({ ...origin(EntityKind.Design, d.id), ...d, kind: EntityKind.Design });
  if (sources.initiative.size)
    for (const i of deps.initiatives.summariesOf([...sources.initiative.keys()]))
      items.push({
        ...origin(EntityKind.Initiative, i.id),
        kind: EntityKind.Initiative,
        projectId: i.project.id,
        key: i.key,
        title: i.title,
        updatedAt: i.updatedAt,
        status: i.status,
        attemptId: i.attemptId,
        done: i.doneCount,
        total: i.itemCount,
      });
  if (sources.batch.size)
    for (const b of deps.batches.summariesOf([...sources.batch.keys()])) {
      const count = (group: TaskDisplayGroup) => b.counts.find((c) => c.group === group)?.count ?? 0;
      const succeeded = count(TaskDisplayGroup.Completed),
        failed = count(TaskDisplayGroup.Failed);
      const review =
        count(TaskDisplayGroup.Review) +
        count(TaskDisplayGroup.FrontendReview) +
        count(TaskDisplayGroup.ArtifactReview);
      const status = review
        ? TaskDisplayGroup.Review
        : b.ended < b.total
          ? TaskDisplayGroup.Running
          : failed
            ? TaskDisplayGroup.Failed
            : succeeded === b.total
              ? TaskDisplayGroup.Completed
              : TaskDisplayGroup.Cancelled;
      items.push({
        ...origin(EntityKind.Batch, b.id),
        kind: EntityKind.Batch,
        projectId: b.project.id,
        key: b.key,
        title: b.title,
        updatedAt: b.createdAt,
        status,
        ended: b.ended,
        succeeded,
        failed,
        review,
        total: b.total,
      });
    }
  for (const schedule of repo.schedules([...sources.schedule.keys()]))
    items.push({ ...origin(EntityKind.Schedule, schedule.id), ...schedule, kind: EntityKind.Schedule });
  return items;
}

const paths = {
  git_review: 'git/reviews',
  design: 'designs',
  initiative: 'initiatives',
  batch: 'batches',
  schedule: 'schedules',
};
export function businessSummary(item: BusinessWork) {
  const { inboxIds, seq, updatedAt, ...summary } = item;
  return { ...summary, pending: inboxIds.length, href: `/${paths[item.kind]}/${item.id}` };
}
const detail = {
  git_review: getGitReviewOp,
  design: getDesignOp,
  initiative: getInitiativeOp,
  batch: getBatchOp,
  schedule: getScheduleOp,
};
function selected<T>(value: T | undefined) {
  if (value === undefined) throw new AppError(ErrorCode.NotFound, 'Position does not belong to this work');
  return value;
}

// 只有通过来源范围核对、明确选择位置时才读取正文。阶段号、任务排序和触发时间都不是定位依据。
export function businessPosition(
  deps: BusinessDeps,
  ref: BusinessReference,
  href: string,
  allowed: (name: string) => boolean,
) {
  if (!allowed(assistantToolName(detail[ref.kind].id))) throw denied();
  switch (ref.kind) {
    case EntityKind.GitReview: {
      const r = deps.gitReviews.get(ref.id);
      const tab = ref.findingId ? 'findings' : ref.tab;
      const finding = ref.findingId ? selected(r.findings.find((v) => v.id === ref.findingId)) : undefined;
      return {
        href: href + (tab ? '?reportTab=' + tab : '') + (finding ? '&findingId=' + finding.id : ''),
        from: r.from,
        to: r.to,
        workspaceId: r.workspaceId,
        tab,
        finding,
        summary: r.summary,
        findings: !finding && tab === 'findings' ? r.findings : undefined,
        impacts: tab === 'impacts' ? r.impacts : undefined,
        regressionChecks: tab === 'regression' ? r.regressionChecks : undefined,
      };
    }
    case EntityKind.Design: {
      const { id, targetKind, targetId } = ref;
      if (!targetKind || !targetId) return;
      const target = sourceContext(deps, { kind: 'design', id, targetKind, targetId }, '');
      return {
        href: `${href}?targetKind=${targetKind}&targetId=${targetId}`,
        targetKind,
        targetId,
        content: target.text,
      };
    }
    case EntityKind.Initiative: {
      if (!ref.itemId) return;
      const item = selected(deps.initiatives.detail(ref.id).items.find((v) => v.id === ref.itemId));
      const { id, key, title, phase, status, requirement, task } = item;
      return { href: href + '?itemId=' + id, item: { id, key, title, phase, status, requirement, taskId: task?.id } };
    }
    case EntityKind.Batch: {
      if (!ref.taskId) return;
      const { target, task } = selected(deps.batches.detail(ref.id).items.find((v) => v.task.id === ref.taskId));
      return {
        href: href + '?taskId=' + task.id,
        target,
        task: { id: task.id, key: task.key, title: task.title, status: task.status },
      };
    }
    case EntityKind.Schedule: {
      if (!ref.runId) return;
      const { id, dueAt, trigger, outcome, task } = selected(
        deps.schedules.detail(ref.id, ref.runId).runs.find((v) => v.id === ref.runId),
      );
      return {
        href: href + '?runId=' + id,
        run: { id, dueAt, trigger, outcome },
        task: task && { id: task.id, key: task.key, title: task.title, status: task.status },
      };
    }
  }
}
