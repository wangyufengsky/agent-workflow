import {
  AppError,
  AssistantToolName,
  assistantToolName,
  type ConditionWaitInput,
  type ConditionWaitReason,
  type DeliveryDTO,
  DeliveryStatus,
  DeliveryStrategy,
  ERROR_HTTP_STATUS,
  type FunctionalTestReport,
  FunctionalTestStatus,
  functionalTestReadOp,
  getDeckOp,
  getTaskOp,
  InputRef,
  isLocalMerge,
  TaskStatus,
} from '@aw/shared';
import type { FunctionalTestsService } from '../functional-tests/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { createWorkReader } from './assistant.work-reader.ts';

type Delivery = NonNullable<ConditionWaitInput['delivery']>;
type Regression = NonNullable<ConditionWaitInput['regression']>;
type Result = { met: boolean; reason?: ConditionWaitReason };
const pending: Result = { met: false },
  met: Result = { met: true };

function deliveryResult(d: DeliveryDTO | null, mode: Delivery['mode']): Result {
  if (!d || d.status === DeliveryStatus.Running) return pending;
  if (d.status !== DeliveryStatus.Succeeded) return { met: false, reason: 'delivery' };
  if (mode === 'merged') {
    if (d.strategy === DeliveryStrategy.PullRequest) {
      if (d.remoteStatus?.state === 'closed') return { met: false, reason: 'delivery' };
      return d.remoteStatus?.state === 'merged' ? met : pending;
    }
    return d.commitSha && isLocalMerge(d.strategy) ? met : { met: false, reason: 'delivery' };
  }
  if (mode && mode !== 'delivered' && mode !== d.strategy) return { met: false, reason: 'delivery' };
  return met;
}

// 只看选定运行的报告。明确指定的用例、版本必须逐一命中，空集合不能算通过。
function regressionResult(report: FunctionalTestReport, scope: Regression): Result {
  const items = scope.cases
    ? scope.cases.map((c) =>
        report.items.find((i) => i.caseId === c.caseId && (c.version === undefined || i.version === c.version)),
      )
    : report.items;
  if (!items.length || items.some((i) => !i)) return { met: false, reason: 'scope' };
  for (const item of items) {
    if (item?.status === FunctionalTestStatus.Failed) return { met: false, reason: 'failed' };
    if (item?.status === FunctionalTestStatus.Blocked) return { met: false, reason: 'blocked' };
    if (item?.status !== FunctionalTestStatus.Passed) return { met: false, reason: 'not_run' };
  }
  return met;
}

type Work = Pick<ReturnType<typeof createWorkReader>, 'positions' | 'projectOf'>;
export type ConditionAccess = {
  work: Work;
  scope: (id: string) => {
    conversation: { archived: boolean; projectId: string | null };
    allowed: (name: string) => boolean;
  };
};

export function readConditionFacts(
  deps: { tasks: TasksService; functionalTests: FunctionalTestsService },
  access: ConditionAccess,
  id: string,
  request: ConditionWaitInput,
) {
  const { delivery, regression, target } = request;
  const rejected = (reason: ConditionWaitReason) => ({
    deliveryMet: false,
    regressionMet: false,
    reason,
    evidence: undefined,
    deliveryKey: undefined,
    slideTitle: undefined,
  });
  try {
    const { conversation, allowed } = access.scope(id);
    if (conversation.archived) return rejected('archived');
    if (
      !allowed(AssistantToolName.SessionWaitFor) ||
      !allowed(assistantToolName(getTaskOp.id)) ||
      (regression && !allowed(assistantToolName(functionalTestReadOp.id))) ||
      (target && !allowed(assistantToolName(getDeckOp.id)))
    )
      return rejected('denied');
    const taskIds = [...new Set([delivery?.taskId, regression?.taskId].filter((v) => v !== undefined))];
    const tasks = deps.tasks.summariesOf(taskIds);
    const foreign = (project: string | null | undefined) =>
      !!(conversation.projectId && project && project !== conversation.projectId);
    if (tasks.some((t) => foreign(t.project.id))) return rejected('denied');
    if (tasks.some((t) => t.status === TaskStatus.Cancelled)) return rejected('cancelled');
    if (tasks.some((t) => t.status === TaskStatus.Failed)) return rejected('failed');
    let slideTitle: string | undefined;
    if (target) {
      if (foreign(access.work.projectOf(InputRef.Deck, target.deckId))) return rejected('denied');
      const [page] = access.work.positions([{ kind: 'deck', id: target.deckId, slideId: target.slideId }]).pages;
      if (!page) return rejected('unavailable');
      slideTitle = page.title;
    }
    const record = delivery ? deps.tasks.lastDelivery(delivery.taskId) : null;
    const done = delivery ? deliveryResult(record, delivery.mode) : met;
    let report: FunctionalTestReport | undefined;
    if (regression) {
      const snapshot = deps.functionalTests.read(regression.taskId, { runId: regression.runId });
      if (!snapshot.runs.length) return rejected('unavailable');
      report = snapshot.reports.findLast(
        (r) => regression.reportVersion === undefined || r.version === regression.reportVersion,
      );
      const version = regression.reportVersion;
      if (!report && version && snapshot.reports.some((r) => r.version > version)) return rejected('scope');
    }
    const passed = regression ? (report ? regressionResult(report, regression) : pending) : met;
    const evidence = {
      delivery: record && {
        strategy: record.strategy,
        commit: record.commitSha,
        remote: record.remoteStatus?.state,
        mergeCommit: record.remoteStatus?.mergeCommit,
      },
      report: report && {
        runId: report.runId,
        version: report.version,
        passed: regression?.cases?.length ?? report.items.length,
      },
    };
    return {
      deliveryKey: tasks.find((t) => t.id === delivery?.taskId)?.key,
      slideTitle,
      deliveryMet: done.met,
      regressionMet: passed.met,
      reason: done.reason ?? passed.reason,
      evidence,
    };
  } catch (error) {
    if (error instanceof AppError && ERROR_HTTP_STATUS[error.code] === 404) return rejected('unavailable');
    if (error instanceof AppError && ERROR_HTTP_STATUS[error.code] === 403) return rejected('denied');
    throw error;
  }
}
