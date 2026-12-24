import {
  AttemptStatus,
  cancelTaskOp,
  ErrorCode,
  getTaskOp,
  NodeStatus,
  retryTaskOp,
  ServerEventType,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, finalVerify, planArgs, taskReaches } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

describe('调度器', () => {
  it('排队期间切换分支只暂停失效任务，其他任务照常启动，切回后可重试', async () => {
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const { project, repo } = await addProject(t, { checkCommand: null });
    const start = () => createTask(t, { projectId: project.id, workflow: 'bugfix' });
    const working = () =>
      waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        ({ attempt }) => attempt.status === AttemptStatus.Running,
      );
    const queued = async () => {
      const ready = taskReaches(t, 'running');
      const task = await start();
      await ready;
      return task;
    };
    for (let i = 0; i < 3; i++) t.fake.enqueue(script().hang());
    const active = working();
    const first = await start();
    await active;
    const second = await queued();
    const third = await queued();
    const tree = t.app.services.worktrees.findByTask(second.id);
    if (!tree) throw new Error('Missing task checkout');
    await repo.git('-C', tree.path, 'switch', '-c', 'unrelated');
    const failed = taskReaches(t, 'failed');
    const next = working();
    await t.call(cancelTaskOp, { id: first.id });
    expect((await failed).id).toBe(second.id);
    expect((await next).taskId).toBe(third.id);
    expect(t.fake.sessions).toHaveLength(2);
    expect((await t.call(getTaskOp, { id: second.id })).body.failure?.code).toBe(
      ErrorCode.AssistantWorkspaceUnavailable,
    );
    await repo.git('-C', tree.path, 'switch', tree.branch);
    await t.call(cancelTaskOp, { id: third.id });
    const resumed = working();
    await t.call(retryTaskOp, { id: second.id });
    expect((await resumed).taskId).toBe(second.id);
    expect(t.fake.sessions).toHaveLength(3);
  });

  it('3 个任务各有两个并行节点：任务占模型额度的份额（留一个给交互）与每任务的上限都生效，所有任务完成', async () => {
    // Three model slots: tasks may use two of them, one stays free for interactive work (D186).
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 3, 'scheduler.maxConcurrentNodesPerTask': 1 });
    const { project } = await addProject(t, { checkCommand: null });
    for (let i = 1; i <= 3; i++) {
      t.fake.enqueue(
        script().callTool('submit_plan', planArgs([{ key: 'a' }, { key: 'b' }, finalVerify(['a', 'b'])])),
        {
          agent: 'aw-planner',
        },
      );
      for (const step of ['a', 'b', '整体验证']) {
        t.fake.enqueue(script().callTool('submit_result', { summary: step }), { title: `T-${i} · ${step}` });
      }
      t.fake.enqueue(script().callTool('submit_review', { verdict: 'pass', summary: 'ok' }), { agent: 'aw-reviewer' });
    }

    const active = new Set<string>();
    const working = new Map<string, Set<string>>();
    let peak = 0;
    let peakPerTask = 0;
    t.app.events.subscribe((event) => {
      if (event.type === ServerEventType.AttemptUpdated) {
        const { attempt } = event.data;
        if (attempt.status === AttemptStatus.Starting || attempt.status === AttemptStatus.Running)
          active.add(attempt.id);
        else active.delete(attempt.id);
        peak = Math.max(peak, active.size);
      }
      if (event.type === ServerEventType.NodeUpdated) {
        const nodes = working.get(event.data.taskId) ?? new Set<string>();
        const busy: readonly NodeStatus[] = [NodeStatus.Running, NodeStatus.WaitingInput, NodeStatus.Verifying];
        if (busy.includes(event.data.node.status)) nodes.add(event.data.node.id);
        else nodes.delete(event.data.node.id);
        working.set(event.data.taskId, nodes);
        peakPerTask = Math.max(peakPerTask, nodes.size);
      }
    });
    let reviewed = 0;
    const allReviewed = waitForEvent(
      t.app.events,
      ServerEventType.TaskUpdated,
      (d) => d.status === 'review' && ++reviewed === 3,
      15_000,
    );
    for (let i = 0; i < 3; i++)
      await createTask(t, { projectId: project.id, workflow: 'feature', requirement: `Task ${i}` });
    await allReviewed;

    expect(peak).toBe(2);
    expect(peakPerTask).toBe(1);
  });
});
