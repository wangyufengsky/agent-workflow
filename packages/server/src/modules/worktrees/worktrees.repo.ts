import { AppError, ErrorCode, WorktreeStatus } from '@aw/shared';
import { and, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { worktreesTable } from './worktrees.table.ts';

export type Worktree = typeof worktreesTable.$inferSelect;

export function createWorktreesRepo(db: DbExecutor) {
  return {
    insert(worktree: Worktree): void {
      db.insert(worktreesTable).values(worktree).run();
    },
    recordComparisonDirectory(id: string, oldRepoPath: string, oldIdentity?: string): void {
      const { changes } = db
        .update(worktreesTable)
        .set({ oldRepoPath, ...(oldIdentity && { oldIdentity }) })
        .where(and(eq(worktreesTable.id, id), eq(worktreesTable.status, WorktreeStatus.Creating)))
        .run();
      if (changes === 0) {
        throw new AppError(ErrorCode.StateTransitionInvalid, 'Comparison workspace is no longer being created', { id });
      }
    },
    find(id: string): Worktree | undefined {
      return db.select().from(worktreesTable).where(eq(worktreesTable.id, id)).get();
    },
    comparisonSources() {
      return db
        .select({ path: worktreesTable.path, taskId: worktreesTable.taskId })
        .from(worktreesTable)
        .where(and(isNotNull(worktreesTable.oldRepoPath), ne(worktreesTable.status, WorktreeStatus.Removed)))
        .all();
    },
    owns(path: string) {
      return (
        db
          .select({ id: worktreesTable.id })
          .from(worktreesTable)
          .where(
            and(
              eq(worktreesTable.path, path),
              inArray(worktreesTable.status, [
                WorktreeStatus.Creating,
                WorktreeStatus.Ready,
                WorktreeStatus.Removing,
                WorktreeStatus.Error,
              ]),
            ),
          )
          .get() !== undefined
      );
    },
    unverified(): Worktree[] {
      const { status, identity, oldIdentity, oldRepoPath } = worktreesTable;
      return db
        .select()
        .from(worktreesTable)
        .where(
          and(eq(status, WorktreeStatus.Ready), or(isNull(identity), and(isNotNull(oldRepoPath), isNull(oldIdentity)))),
        )
        .all();
    },
    recordIdentities(id: string, changes: { identity?: string; oldIdentity?: string }) {
      db.update(worktreesTable)
        .set(changes)
        .where(
          and(
            eq(worktreesTable.id, id),
            eq(worktreesTable.status, WorktreeStatus.Ready),
            changes.identity ? isNull(worktreesTable.identity) : undefined,
            changes.oldIdentity ? isNull(worktreesTable.oldIdentity) : undefined,
          ),
        )
        .run();
    },
    listByStatus(status: WorktreeStatus): Worktree[] {
      return db.select().from(worktreesTable).where(eq(worktreesTable.status, status)).all();
    },
    listByProject(projectId: string): Worktree[] {
      return db.select().from(worktreesTable).where(eq(worktreesTable.projectId, projectId)).all();
    },
    listByTasks(taskIds: readonly string[]): Worktree[] {
      return taskIds.length === 0
        ? []
        : db
            .select()
            .from(worktreesTable)
            .where(inArray(worktreesTable.taskId, [...taskIds]))
            .all();
    },
    taskAt(path: string): string | undefined {
      return db
        .select({ taskId: worktreesTable.taskId })
        .from(worktreesTable)
        .where(and(eq(worktreesTable.path, path), eq(worktreesTable.status, WorktreeStatus.Ready)))
        .get()?.taskId;
    },
    findByTask(taskId: string): Worktree | undefined {
      return db.select().from(worktreesTable).where(eq(worktreesTable.taskId, taskId)).get();
    },
    /** The only status write (09 §1): guarded by the expected current status. */
    updateStatus(
      id: string,
      from: WorktreeStatus,
      to: WorktreeStatus,
      changes: { error?: string; removedAt?: number | null; identity?: string } = {},
    ): void {
      const result = db
        .update(worktreesTable)
        .set({ status: to, ...changes })
        .where(and(eq(worktreesTable.id, id), eq(worktreesTable.status, from)))
        .run();
      if (result.changes === 0) {
        throw new AppError(ErrorCode.StateTransitionInvalid, `worktree ${id} is no longer ${from}`, {
          entity: 'worktree',
          from,
          to,
        });
      }
    },
    delete(id: string): void {
      db.delete(worktreesTable).where(eq(worktreesTable.id, id)).run();
    },
  };
}
