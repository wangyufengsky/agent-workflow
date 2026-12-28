import { errorInfoSchema } from '@aw/shared';
import { eq, inArray } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { attemptsTable as attempts } from '../attempts/index.ts';
import { gitReviewsTable as reviews } from '../git-reviews/index.ts';
import { projectsTable as projects } from '../projects/index.ts';

// 只批量取协作摘要需要的字段，源码、审查报告和工作区路径留在详情。
export function reviewProgress(db: DbExecutor, ids: string[]) {
  if (!ids.length) return [];
  return db
    .select({
      id: reviews.id,
      attemptId: reviews.attemptId,
      projectId: reviews.projectId,
      project: projects.name,
      label: reviews.label,
      permissionMode: reviews.permissionMode,
      status: attempts.status,
      error: attempts.error,
      createdAt: reviews.createdAt,
      finishedAt: reviews.finishedAt,
    })
    .from(reviews)
    .innerJoin(attempts, eq(attempts.id, reviews.attemptId))
    .innerJoin(projects, eq(projects.id, reviews.projectId))
    .where(inArray(reviews.id, ids))
    .all()
    .map(({ error, ...row }) => ({
      ...row,
      problem: error === null ? null : errorInfoSchema.parse(JSON.parse(error)).code,
    }));
}
