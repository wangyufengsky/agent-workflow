import { BuiltinRoleKey } from '@aw/builtin';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AppError,
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  DiffSide,
  ErrorCode,
  type GitFindingStatus,
  type GitReviewDTO,
  GitReviewTarget,
  type GitReviewTargetInput,
  PermissionMode,
  ServerEventType,
  SessionAgent,
  type SubmitFindingsInput,
} from '@aw/shared';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { OperationExecution } from '../../core/operations/operations.ts';
import type { AttemptsService } from '../attempts/index.ts';
import type { ReadonlyPermissionPolicy } from '../permissions/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { inspectWorktree, resolveReviewCheckout } from './git-reviews.checkout.ts';
import { mergeGitComparison } from './git-reviews.comparison.ts';
import {
  readReviewEvidence,
  validateComparisonPaths,
  validateReviewImpacts,
  worktreeChanged,
} from './git-reviews.evidence.ts';
import { exportGitReviewReport } from './git-reviews.exporter.ts';
import { prepareReview, type ReviewPreparation, reviewPatterns } from './git-reviews.prepare.ts';
import { createGitReviewsRepo, type Review } from './git-reviews.repo.ts';
import { validateFindings } from './git-reviews.target.ts';

export type GitReviewsServiceDeps = ReviewPreparation & {
  db: Db;
  unit: UnitOfWork;
  attempts: AttemptsService;
  projects: ProjectsService;
  workspaceDirectory(projectId: string, workspaceId: string): string;
  roles: RolesService;
  settings: SettingsService;
};

/** Prefix of the opencode session titles of reviews (the titles show only in opencode). */
const SESSION_TITLE_PREFIX = 'Review';

/** AI reviews in the Git workbench (27 §4, D109): read-only attempts that report structured findings. */
export function createGitReviewsService(deps: GitReviewsServiceDeps) {
  const { unit, clock, attempts, projects, roles, settings } = deps;
  const repo = createGitReviewsRepo(deps.db);

  function mustFind(id: string): Review {
    const review = repo.find(id);
    if (review === undefined) throw new AppError(ErrorCode.GitReviewNotFound, `No review ${id}`, { id });
    return review;
  }

  function evidencePatterns(review: Review) {
    // 设计可独立更新或删除，复查不能因此放开启动时已排除的文件。
    const current = [
      ...new Set([...(review.checkout?.excludePatterns ?? []), ...reviewPatterns(deps.designs, review.designId)]),
    ];
    const fromId = review.comparison?.fromDesignId;
    return { old: fromId && fromId !== review.designId ? reviewPatterns(deps.designs, fromId) : current, new: current };
  }

  function toDto(review: Review): GitReviewDTO {
    const attempt = attempts.get(review.attemptId);
    return {
      id: review.id,
      attemptId: review.attemptId,
      projectId: review.projectId,
      target: review.target,
      ...(review.toSha === null &&
        review.checkout && {
          workspaceId: review.checkout.workspaceId,
          workspaceKind: review.checkout.kind,
        }),
      label: review.label,
      from: review.fromSha,
      to: review.toSha,
      parent: review.parent,
      focus: review.focus,
      permissionMode: review.permissionMode,
      files: review.files.map(({ worktreeHash: _hash, designUncovered: _uncovered, ...file }) => file),
      uncoveredPaths: [...new Set(review.files.flatMap((file) => file.designUncovered ?? []))],
      designId: review.designId,
      designMatch: review.designMatch,
      designSnapshotSha: review.designSnapshotSha,
      impactTruncated: review.impactTruncated,
      impacts: review.impacts,
      regressionChecks: review.regressionChecks,
      comparison: review.comparison,
      status: attempt.status,
      model: attempt.model,
      error: attempt.error,
      summary: review.summary,
      findings: review.findings,
      createdAt: review.createdAt,
      finishedAt: review.finishedAt,
    };
  }

  const publish = (review: Pick<Review, 'id' | 'projectId'>) =>
    unit.publish({
      type: ServerEventType.GitReviewUpdated,
      data: { reviewId: review.id, projectId: review.projectId },
    });

  const isRunning = (review: Review) => ACTIVE_ATTEMPT_STATUSES.includes(attempts.get(review.attemptId).status);

  /**
   * Projects whose review is being started: between the check and the review's row, resolving the diff awaits git,
   * and a second request in that window would start a second (billable) session.
   */
  const starting = new Map<string, { id: string | undefined; directory: string }>();

  function assertIdle(projectId: string): void {
    if (starting.has(projectId)) {
      throw new AppError(ErrorCode.GitReviewRunning, 'A review of this project is being started', { projectId });
    }
    const running = repo.list(projectId).find(isRunning);
    if (running !== undefined) {
      throw new AppError(ErrorCode.GitReviewRunning, 'A review of this project is still running', {
        reviewId: running.id,
      });
    }
  }

  const ended = new Set<(reviewId: string) => void>();
  attempts.onSignal(({ type, attempt }) => {
    if (attempt.kind !== AttemptKind.GitReview) return;
    const review = repo.findByAttempt(attempt.id);
    // Every review attempt is recorded with its review in the call that starts it.
    if (review === undefined) throw new Error(`Review attempt ${attempt.id} has no review`);
    unit.transact(() => {
      if (type === 'ended') repo.finish(review.id, clock.now());
      publish(review);
      // 只有结束信号触发回传，和结束时间一起入库。提交发现、切档与处置只更新卡片。
      if (type === 'ended') for (const listener of ended) listener(review.id);
    });
  });

  const inspect = (review: Review) =>
    inspectWorktree(deps.resolveCheckout, review, attempts.get(review.attemptId).directory);

  return {
    onEnded(listener: (reviewId: string) => void) {
      ended.add(listener);
    },
    // 取证期间尚无尝试行。插入后由统一的尝试占用检查接管。
    occupiesWorkspace: (id: string | undefined, directory: string) =>
      [...starting.values()].some((s) => (id !== undefined && id === s.id) || directory === s.directory),
    get: (id: string): GitReviewDTO => toDto(mustFind(id)),
    permissionPolicy(attemptId: string): ReadonlyPermissionPolicy | undefined {
      const review = repo.findByAttempt(attemptId);
      // 始终询问沿用原来的人工审批路径。帮我批准只核对本次变更清单中的文件。
      if (!review || review.permissionMode === PermissionMode.Ask) return undefined;
      return {
        mode: review.permissionMode,
        intent: `Review ${review.label}\n${review.focus ?? ''}`,
        canReadFile: (path) => review.files.some((file) => file.path === path || file.oldPath === path),
      };
    },
    setPermissionMode(id: string, permissionMode: PermissionMode): GitReviewDTO {
      const review = mustFind(id);
      if (!isRunning(review)) throw new AppError(ErrorCode.StateTransitionInvalid, 'This Git review has ended');
      unit.transact(() => {
        repo.setPermissionMode(id, permissionMode);
        publish(review);
      });
      return toDto({ ...review, permissionMode });
    },
    async detail(id: string): Promise<GitReviewDTO> {
      const review = mustFind(id);
      const dto = toDto(review);
      if (review.toSha === null) {
        const source = await inspect(review);
        dto.worktreeAvailable = source !== undefined;
        if (source && dto.status === AttemptStatus.Succeeded)
          dto.worktreeChanged = await worktreeChanged(source, review, evidencePatterns(review).new);
      }
      return dto;
    },
    list: (projectId: string, toSha?: string): GitReviewDTO[] => {
      projects.getRecord(projectId);
      return repo.list(projectId, toSha).map(toDto);
    },

    /** 从解析到持久化按项目占位，报告与尝试同事务写入（27 §4.3）。 */
    async start(
      projectId: string,
      input: GitReviewTargetInput,
      focus: string | undefined,
      execution?: OperationExecution,
      permissionMode: PermissionMode = PermissionMode.Ask,
    ): Promise<GitReviewDTO> {
      const project = projects.getRepository(projectId);
      attempts.requireReady();
      assertIdle(projectId);
      const workspaceId = input.kind === GitReviewTarget.Worktree ? input.workspaceId : undefined;
      const location = workspaceId ? deps.workspaceDirectory(projectId, workspaceId) : project.repoPath;
      starting.set(projectId, { id: workspaceId, directory: location });
      try {
        await execution?.revalidate();
        const { review, directory, prompt } = await prepareReview(deps, project, input, focus, workspaceId);
        await execution?.revalidate(undefined, permissionMode);
        const reviewer = roles.getByKey(BuiltinRoleKey.Reviewer);
        await attempts.start(
          {
            id: review.attemptId,
            kind: AttemptKind.GitReview,
            agent: SessionAgent.CodeReviewer,
            projectId: project.id,
            taskId: null,
            nodeId: null,
            roleId: reviewer.id,
            directory,
            beforeLaunch: async () => {
              await resolveReviewCheckout(deps.resolveCheckout, review, directory, 'dispatch');
              // 排队、创建原生会话期间双方都可以切档，首条消息派发前必须按保存的档位复核。
              await execution?.revalidate('launch', mustFind(review.id).permissionMode);
            },
            title: `${SESSION_TITLE_PREFIX} · ${project.name} · ${review.label}`,
            model: reviewer.model ?? settings.get('ai.defaultModel'),
            prompt,
          },
          () => {
            repo.insert({ ...review, permissionMode });
            publish(review);
          },
        );
        return toDto(mustFind(review.id));
      } finally {
        starting.delete(projectId);
      }
    },

    async stop(id: string): Promise<GitReviewDTO> {
      const review = mustFind(id);
      await attempts.abort(review.attemptId);
      return toDto(mustFind(id));
    },

    /** `submit_findings` (27 §4.4): checked against the reviewed diff, then stored and the attempt finishes. */
    async submitFindings(attempt: AttemptDTO, input: SubmitFindingsInput): Promise<void> {
      const review = repo.findByAttempt(attempt.id);
      if (review === undefined) throw new Error(`Review attempt ${attempt.id} has no review`);
      const { directory: repoPath } = await resolveReviewCheckout(
        deps.resolveCheckout,
        review,
        attempt.directory,
        'dispatch',
      );
      await validateFindings(repoPath, { from: review.fromSha, to: review.toSha, files: review.files }, input.findings);
      const exclusions = evidencePatterns(review);
      await validateReviewImpacts(repoPath, review, input, exclusions);
      const comparison = mergeGitComparison(review.comparison, input.comparison, input.summary);
      if (input.comparison && review.toSha !== null) {
        await validateComparisonPaths(
          repoPath,
          review.fromSha,
          review.toSha,
          review.files,
          input.comparison,
          exclusions,
        );
      }
      unit.transact(() => {
        repo.setResult(review.id, input.summary, input.findings, input.impacts, input.regression_checks, comparison);
        attempts.markSubmitted(attempt.id);
        publish(review);
      });
    },

    updateFindingStatus(id: string, findingId: string, status: GitFindingStatus) {
      return unit.transact(() => {
        mustFind(id);
        const updated = repo.updateFindingStatus(id, findingId, status);
        if (!updated) throw new AppError(ErrorCode.NotFound, 'No such finding in this review', { findingId });
        publish(updated);
        return toDto(updated);
      });
    },

    async evidence(id: string, path: string, side: DiffSide) {
      const review = mustFind(id);
      // 冻结提交依然可从项目的对象库取证，只有未提交的新侧需要原工作树。
      const directory =
        review.toSha === null && side === DiffSide.New
          ? (await inspect(review))?.directory
          : projects.getRecord(review.projectId).repoPath;
      return readReviewEvidence(directory, review, path, side, evidencePatterns(review));
    },

    async export(id: string, targetDir: string, overwrite?: boolean) {
      const record = mustFind(id);
      const review = toDto(record);
      if (review.status !== AttemptStatus.Succeeded)
        throw new AppError(ErrorCode.StateTransitionInvalid, 'Only a completed review can be exported');
      const project = projects.getRecord(review.projectId);
      const sourceDirectory = attempts.get(review.attemptId).directory;
      if (review.workspaceId) review.worktreeAvailable = (await inspect(record)) !== undefined;
      return exportGitReviewReport(review, { ...project, sourceDirectory }, targetDir, overwrite);
    },

    /** Deleting a project (by the tasks module): no review may be running. */
    assertProjectIdle: assertIdle,

    /** Within the project deletion's transaction: the reviews go with the project, their attempts here. */
    deleteByProject(projectId: string): void {
      const attemptIds = repo.attemptIdsOf(projectId);
      repo.deleteByProject(projectId);
      attempts.delete(attemptIds);
    },
  };
}
export type GitReviewsService = ReturnType<typeof createGitReviewsService>;
