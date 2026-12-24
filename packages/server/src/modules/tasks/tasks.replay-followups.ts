import { createHash } from 'node:crypto';
import {
  AppError,
  type comparisonReplayDispositionOp,
  type comparisonReplayRepairOp,
  ErrorCode,
  REQUIREMENT_MAX_CHARS,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  TASK_TITLE_MAX_CHARS,
} from '@aw/shared';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { resolveCommit } from '../git/index.ts';
import { comparisonInput, latestComparisonReport, replayNode, replayScenarios } from './tasks.comparison.ts';
import type { TaskLifecycle } from './tasks.lifecycle.ts';
import type { TaskState, TasksServiceDeps } from './tasks.state.ts';
import { testFollowupsTable } from './tasks.table.ts';

export function createComparisonFollowups(deps: TasksServiceDeps, state: TaskState, lifecycle: TaskLifecycle) {
  const { db, nodes, projects, unit, workflows } = deps;

  function report(taskId: string, nodeId: string) {
    const task = state.get(taskId);
    const steps = nodes.listByTask(taskId);
    const node = latestComparisonReport(steps);
    const archive = replayNode(steps);
    const evidence = archive?.result?.replayEvidence;
    const reportInput = comparisonInput(steps, task.comparisonReplay?.source);
    if (
      node?.id !== nodeId ||
      archive?.result == null ||
      evidence === undefined ||
      reportInput === undefined ||
      task.comparisonReplay === null ||
      task.oldProjectId === null ||
      task.oldCommit === null ||
      task.baseCommit === null
    )
      throw new AppError(ErrorCode.NotFound, 'The requested comparison report is unavailable');
    return {
      task,
      node,
      archive,
      result: archive.result,
      evidence,
      reportInput,
      replay: task.comparisonReplay,
      oldProjectId: task.oldProjectId,
      oldCommit: task.oldCommit,
      baseCommit: task.baseCommit,
    };
  }

  function disposition({ taskId, nodeId, disposition: decision }: z.input<typeof comparisonReplayDispositionOp.input>) {
    const { archive, result, evidence } = report(taskId, nodeId);
    if (
      !evidence.some(
        ({ id, differences }) => id === decision.sceneId && differences.some(({ path }) => path === decision.path),
      )
    )
      throw new AppError(ErrorCode.NotFound, 'Replay difference not found');
    const previous = result.replayDispositions ?? [];
    nodes.updateFinishedResult(archive.id, {
      ...result,
      replayDispositions: [
        ...previous.filter((item) => item.sceneId !== decision.sceneId || item.path !== decision.path),
        decision,
      ],
    });
    return { saved: true as const };
  }

  async function followup({ taskId, nodeId, selection }: z.input<typeof comparisonReplayRepairOp.input>, ref?: string) {
    const original = report(taskId, nodeId);
    const { task, evidence, oldProjectId, oldCommit, baseCommit, replay, reportInput } = original;
    const picked = selection.map(({ sceneId, path }) => {
      const scene = evidence.find(({ id }) => id === sceneId);
      const diff = scene?.differences.find((item) => item.path === path);
      if (scene === undefined || ((path !== undefined || ref === undefined) && diff === undefined))
        throw new AppError(ErrorCode.ValidationFailed, 'Select a recorded replay scene or difference');
      return { scene, diff };
    });
    const retest = ref !== undefined;
    const project = retest ? projects.getRepository(task.projectId) : projects.getRecord(task.projectId);
    const commit = retest ? await resolveCommit(project.repoPath, ref) : baseCommit;
    if (retest && commit === baseCommit)
      throw new AppError(ErrorCode.ValidationFailed, 'Choose a different new-system commit for retest');
    const selectedScenes = new Set(picked.map(({ scene }) => scene.id));
    const requestKey = createHash('sha256')
      .update(
        JSON.stringify([
          nodeId,
          ref === undefined ? 'comparison_repair' : 'comparison_retest',
          commit,
          [...new Set(selection.map(({ sceneId, path }) => JSON.stringify([sceneId, path])))].sort(),
        ]),
      )
      .digest('hex');
    const prior = () =>
      db
        .select({ taskId: testFollowupsTable.taskId })
        .from(testFollowupsTable)
        .where(eq(testFollowupsTable.requestKey, requestKey))
        .get();
    const kind = retest ? 'rerun' : 'repair';
    const input = {
      projectId: project.id,
      workflowId: retest ? task.workflowId : workflows.latest('bugfix').id,
      baseBranch: retest ? commit : project.defaultBranch,
      title: `${retest ? '复测' : '修复'} · ${task.title}`.slice(0, TASK_TITLE_MAX_CHARS),
      requirement: [
        `来源任务 ${task.key}，比对报告 ${nodeId}。`,
        ...(retest
          ? ['只复测所选场景。静态规则来自上一份报告，按该报告的新系统固定提交引用。']
          : [
              '根据所选业务比对差异修复新系统。',
              ...picked.map(({ scene, diff }) => `${scene.title} v${scene.version} · ${JSON.stringify(diff)}`),
            ]),
      ]
        .join('\n\n')
        .slice(0, REQUIREMENT_MAX_CHARS),
      ...(retest ? { comparison: { oldProjectId, oldRef: oldCommit } } : {}),
    };
    if (retest && workflows.get(task.workflowId).key !== SYSTEM_COMPARE_WORKFLOW_KEY)
      throw new AppError(ErrorCode.ValidationFailed, 'The task is not a system comparison');
    const branch = await lifecycle.checkCreate(input);
    const selectedRows = new Set(evidence.filter(({ id }) => selectedScenes.has(id)).map(({ row }) => row));
    const transactions = reportInput.transactions.filter(({ row }) => selectedRows.has(row));
    const rules = reportInput.rules?.filter(({ row }) => selectedRows.has(row));
    const selectedReplay = retest
      ? replayScenarios(replay, nodes.listByTask(task.id)).filter(({ id }) => selectedScenes.has(id))
      : [];
    return unit.transact(() => {
      const duplicate = prior();
      if (duplicate !== undefined) return duplicate;
      const id = lifecycle.insertDraft({
        ...input,
        baseBranch: branch,
        ...(retest
          ? {
              comparisonReplay: {
                command: replay.command,
                scenarios: selectedReplay.map(({ id: _id, row: _row, ...scene }) => scene),
                source: {
                  nodeId,
                  bindings: selectedReplay.map(({ id, row }) => ({ sceneId: id, row })),
                  staticCommit: replay.source?.staticCommit ?? baseCommit,
                  input: { ...reportInput, transactions, ...(rules === undefined ? {} : { rules }) },
                },
              },
            }
          : { testStartCommit: commit }),
      });
      db.insert(testFollowupsTable)
        .values({
          taskId: id,
          sourceId: taskId,
          kind,
          executions: [...selectedScenes],
          requestKey,
        })
        .run();
      state.publish(taskId);
      unit.afterCommit(() => lifecycle.start(id));
      return { taskId: id };
    });
  }

  return { disposition, followup };
}
