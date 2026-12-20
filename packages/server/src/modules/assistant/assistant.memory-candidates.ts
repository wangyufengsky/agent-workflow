import { createHash, randomUUID } from 'node:crypto';
import {
  AcceptanceCheckKind,
  AppError,
  ASSISTANT_MEMORY_MAX_CHARS,
  type AssistantMemoryDTO,
  AttemptStatus,
  ErrorCode,
  FindingSeverity,
  GitFindingStatus,
  type GitReviewDTO,
  IssueSeverity,
  type ListMemoryCandidatesQuery,
  type MemoryCandidateDTO,
  MemoryCandidateSourceKind,
  MemoryCandidateStatus,
  ServerEventType,
  type TaskDetailDTO,
  TaskStatus,
} from '@aw/shared';
import { and, desc, eq, type SQL } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { AssistantMemory } from './assistant.memory.ts';
import { assistantMemoriesTable, assistantMemoryCandidatesTable as candidates } from './assistant.table.ts';

const MAX_CANDIDATES_PER_SOURCE = 5;
const MIN_CONTENT_CHARS = 8;

export type ExtractedCandidate = {
  sourceKind: MemoryCandidateSourceKind;
  content: string;
};

function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clampMemory(text: string): string {
  const clean = normalizeText(text);
  const chars = Array.from(clean);
  if (chars.length <= ASSISTANT_MEMORY_MAX_CHARS) return clean;
  return `${chars.slice(0, ASSISTANT_MEMORY_MAX_CHARS - 1).join('')}…`;
}

function fingerprintOf(text: string): string {
  return createHash('sha256').update(normalizeText(text).toLowerCase()).digest('hex').slice(0, 24);
}

/** Zero-AI extraction of reusable project lessons from a completed/review-ready task's checks and retries. */
export function extractTaskMemoryCandidates(task: TaskDetailDTO): ExtractedCandidate[] {
  const items: ExtractedCandidate[] = [];
  const seen = new Set<string>();
  const add = (sourceKind: MemoryCandidateSourceKind, raw: string) => {
    if (items.length >= MAX_CANDIDATES_PER_SOURCE) return;
    const content = clampMemory(raw);
    if (Array.from(content).length < MIN_CONTENT_CHARS) return;
    const fp = fingerprintOf(content);
    if (seen.has(fp)) return;
    seen.add(fp);
    items.push({ sourceKind, content });
  };

  // 1. High-signal AI review issues from task result checks (blocker & major first, then minor).
  const severityOrder: Record<IssueSeverity, number> = {
    [IssueSeverity.Blocker]: 0,
    [IssueSeverity.Major]: 1,
    [IssueSeverity.Minor]: 2,
  };
  const issues: Array<{ severity: IssueSeverity; path?: string | undefined; description: string }> = [];
  for (const check of task.result?.checks ?? []) {
    if (check.evidence?.kind === AcceptanceCheckKind.AiReview) {
      for (const issue of check.evidence.issues) issues.push(issue);
    }
  }
  issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  for (const issue of issues) {
    const loc = issue.path ? `·${issue.path}` : '';
    add(MemoryCandidateSourceKind.TaskReview, `[评审关注${loc}] ${issue.description}`);
  }

  // 2. Lessons from nodes that required retries before passing.
  for (const node of task.nodes) {
    if (node.attemptCount <= 1) continue;
    const summary = node.resultSummary ? normalizeText(node.resultSummary) : '';
    if (Array.from(summary).length >= MIN_CONTENT_CHARS) {
      add(MemoryCandidateSourceKind.TaskRetry, `[重试经验·${node.title}] ${summary}`);
    }
  }

  // 3. Diff scope violations surfaced during acceptance.
  for (const check of task.result?.checks ?? []) {
    if (check.evidence?.kind === AcceptanceCheckKind.DiffScope && !check.passed && check.evidence.outside.length > 0) {
      add(
        MemoryCandidateSourceKind.TaskReview,
        `[改动边界·${check.nodeTitle}] 避免修改超出范围的文件：${check.evidence.outside.slice(0, 4).join('、')}`,
      );
    }
  }

  return items;
}

/** Zero-AI extraction of reusable project conventions/pitfalls from a completed Git AI review. */
export function extractGitReviewMemoryCandidates(review: GitReviewDTO): ExtractedCandidate[] {
  if (review.status !== AttemptStatus.Succeeded) return [];
  const items: ExtractedCandidate[] = [];
  const seen = new Set<string>();
  const order: Record<FindingSeverity, number> = {
    [FindingSeverity.Blocker]: 0,
    [FindingSeverity.Major]: 1,
    [FindingSeverity.Minor]: 2,
  };
  const ranked = review.findings
    .filter((f) => f.status !== GitFindingStatus.Dismissed && f.severity !== FindingSeverity.Minor)
    .toSorted((a, b) => order[a.severity] - order[b.severity]);
  for (const finding of ranked) {
    if (items.length >= MAX_CANDIDATES_PER_SOURCE) break;
    const detail = finding.suggestion ?? finding.description;
    const content = clampMemory(`[代码审查·${finding.path}] ${finding.title}：${detail}`);
    if (Array.from(content).length < MIN_CONTENT_CHARS) continue;
    const fp = fingerprintOf(content);
    if (seen.has(fp)) continue;
    seen.add(fp);
    items.push({ sourceKind: MemoryCandidateSourceKind.GitReview, content });
  }
  return items;
}

export function createMemoryCandidatesService({
  db,
  clock,
  unit,
  memory,
  tasks,
  gitReviews,
  events,
  log,
}: {
  db: Db;
  clock: Clock;
  unit: UnitOfWork;
  memory: AssistantMemory;
  tasks: TasksService;
  gitReviews: GitReviewsService;
  events: EventBus;
  log: Logger;
}) {
  function saveExtracted(
    projectId: string,
    sourceId: string,
    sourceLabel: string,
    extracted: readonly ExtractedCandidate[],
  ): MemoryCandidateDTO[] {
    if (extracted.length === 0) return [];
    const existingMemories = new Set(
      db
        .select({ content: assistantMemoriesTable.content })
        .from(assistantMemoriesTable)
        .where(eq(assistantMemoriesTable.projectId, projectId))
        .all()
        .map((row) => fingerprintOf(row.content)),
    );
    const now = clock.now();
    const inserted: MemoryCandidateDTO[] = [];
    for (const item of extracted) {
      const fp = fingerprintOf(item.content);
      if (existingMemories.has(fp)) continue;
      const row = {
        id: randomUUID(),
        projectId,
        sourceKind: item.sourceKind,
        sourceId,
        sourceLabel,
        content: item.content,
        fingerprint: fp,
        status: MemoryCandidateStatus.Pending,
        memoryId: null,
        createdAt: now,
        resolvedAt: null,
      };
      const result = db.insert(candidates).values(row).onConflictDoNothing().run();
      if (result.changes > 0) inserted.push(row);
    }
    return inserted;
  }

  function extractForTask(taskId: string): MemoryCandidateDTO[] {
    const detail = tasks.detail(taskId);
    const extracted = extractTaskMemoryCandidates(detail);
    return saveExtracted(detail.project.id, detail.id, `${detail.key} · ${detail.title}`, extracted);
  }

  function extractForGitReview(reviewId: string): MemoryCandidateDTO[] {
    const review = gitReviews.get(reviewId);
    const extracted = extractGitReviewMemoryCandidates(review);
    return saveExtracted(review.projectId, review.id, `代码审查 · ${review.label}`, extracted);
  }

  events.subscribe((event) => {
    if (
      event.type === ServerEventType.TaskUpdated &&
      (event.data.status === TaskStatus.Review || event.data.status === TaskStatus.Completed)
    ) {
      try {
        extractForTask(event.data.id);
      } catch (err) {
        if (err instanceof AppError && err.code === ErrorCode.TaskNotFound) return;
        log.warn({ err, taskId: event.data.id }, 'failed to extract task memory candidates');
      }
    } else if (event.type === ServerEventType.GitReviewUpdated) {
      try {
        extractForGitReview(event.data.reviewId);
      } catch (err) {
        if (err instanceof AppError && err.code === ErrorCode.GitReviewNotFound) return;
        log.warn({ err, reviewId: event.data.reviewId }, 'failed to extract git review memory candidates');
      }
    }
  });

  function mustFind(id: string): MemoryCandidateDTO {
    const row = db.select().from(candidates).where(eq(candidates.id, id)).get();
    if (row === undefined) {
      throw new AppError(ErrorCode.AssistantMemoryCandidateNotFound, 'Memory candidate not found', { id });
    }
    return row;
  }

  return {
    list(query: ListMemoryCandidatesQuery = {}): MemoryCandidateDTO[] {
      const filters: SQL[] = [];
      if (query.projectId !== undefined) filters.push(eq(candidates.projectId, query.projectId));
      if (query.sourceId !== undefined) filters.push(eq(candidates.sourceId, query.sourceId));
      if (query.status !== undefined) filters.push(eq(candidates.status, query.status));
      return db
        .select()
        .from(candidates)
        .where(filters.length > 0 ? and(...filters) : undefined)
        .orderBy(desc(candidates.createdAt), desc(candidates.id))
        .all();
    },
    accept(id: string, editedContent?: string): { candidate: MemoryCandidateDTO; memory: AssistantMemoryDTO } {
      return unit.transact(() => {
        const current = mustFind(id);
        if (current.status !== MemoryCandidateStatus.Pending) {
          throw new AppError(ErrorCode.AssistantMemoryCandidateResolved, 'Memory candidate is already resolved', {
            id,
            status: current.status,
          });
        }
        const finalContent = editedContent ?? current.content;
        const saved = memory.create(current.projectId, finalContent, null);
        const now = clock.now();
        const updated = db
          .update(candidates)
          .set({
            content: finalContent,
            status: MemoryCandidateStatus.Accepted,
            memoryId: saved.id,
            resolvedAt: now,
          })
          .where(eq(candidates.id, id))
          .returning()
          .get();
        if (updated === undefined) {
          throw new AppError(ErrorCode.AssistantMemoryCandidateNotFound, 'Memory candidate not found', { id });
        }
        return { candidate: updated, memory: saved };
      });
    },
    dismiss(id: string): MemoryCandidateDTO {
      const current = mustFind(id);
      if (current.status !== MemoryCandidateStatus.Pending) {
        throw new AppError(ErrorCode.AssistantMemoryCandidateResolved, 'Memory candidate is already resolved', {
          id,
          status: current.status,
        });
      }
      const updated = db
        .update(candidates)
        .set({ status: MemoryCandidateStatus.Dismissed, resolvedAt: clock.now() })
        .where(eq(candidates.id, id))
        .returning()
        .get();
      if (updated === undefined) {
        throw new AppError(ErrorCode.AssistantMemoryCandidateNotFound, 'Memory candidate not found', { id });
      }
      return updated;
    },
    extractForTask,
    extractForGitReview,
  };
}

export type MemoryCandidatesService = ReturnType<typeof createMemoryCandidatesService>;
