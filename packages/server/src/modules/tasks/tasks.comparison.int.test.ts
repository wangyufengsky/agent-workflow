import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  cancelTaskOp,
  createTaskOp,
  deleteTaskOp,
  ErrorCode,
  getTaskOp,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  startTaskOp,
  TaskStatus,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { comparisonSnapshotPath } from '../worktrees/index.ts';

it('比对失败后取消和删除任务时保留占用老侧路径的同提交用户工作区', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const legacy = await addProject(t);
    const created = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: legacy.project.id },
      requirement: '比较交易入口',
      start: false,
    });
    expect(created.status).toBe(201);
    const { id: taskId, key } = created.body;
    const path = join(await realpath(t.dataDir), 'worktrees', current.project.slug, key);
    const oldPath = comparisonSnapshotPath({ path, taskId });
    const commit = (await legacy.repo.git('rev-parse', 'HEAD')).trim();
    await mkdir(dirname(oldPath), { recursive: true });
    await legacy.repo.git('worktree', 'add', '--detach', oldPath, commit);
    const changed = join(oldPath, 'user-notes.txt');
    await writeFile(changed, 'Keep this user file');
    const failed = taskReaches(t, TaskStatus.Failed);
    expect((await t.call(startTaskOp, { id: taskId })).status).toBe(200);
    await failed;
    expect((await t.call(getTaskOp, { id: taskId })).body.failure).toMatchObject({
      code: ErrorCode.WorktreeCreateFailed,
    });
    expect((await t.call(cancelTaskOp, { id: taskId })).status).toBe(200);
    expect((await t.call(deleteTaskOp, { id: taskId })).status).toBe(204);
    expect(await readFile(changed, 'utf8')).toBe('Keep this user file');
    expect(await legacy.repo.git('worktree', 'list', '--porcelain')).toContain(`HEAD ${commit}\ndetached`);
  } finally {
    await t.close();
  }
});
