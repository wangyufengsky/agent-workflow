import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AttemptKind,
  cancelTaskOp,
  deleteTaskOp,
  getAttemptContextOp,
  RoleBaseAgent,
  updateSettingsOp,
} from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { handoffReply } from '../../../test/helpers/continuity-model.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';
import { handoffWindow, windowScope } from '../../../test/helpers/window.ts';
import { SessionPurpose } from './opencode.dispatch.ts';

it('单槽任务借用当前采样权，切换尝试后释放 Worker 并丢弃迟到回复，重用会话时只采用新结果', async () => {
  const t = await createTestApp();
  const { repo, project } = await addProject(t);
  const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', start: false });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const attempts = t.app.services.attempts;
  const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  const entered = Promise.withResolvers<{ sessionId: string; directory: string; signal: AbortSignal }>();
  const reply = Promise.withResolvers<string>();
  let requests = 0;
  t.fake.promptDocument = async (input) => {
    requests++;
    if (!input.signal) throw new Error('Worker has no cancellation signal');
    entered.resolve({ ...input, signal: input.signal });
    return reply.promise;
  };
  try {
    t.fake.enqueue(script().hang());
    const first = await attempts.start({
      taskId: task.id,
      projectId: project.id,
      nodeId: null,
      roleId: null,
      kind: AttemptKind.Plan,
      agent: RoleBaseAgent.Planner,
      directory: repo.path,
      title: 'Summary owner',
      model: 'opencode/fake-model',
      prompt: 'Plan',
    });
    const sessionId = first.opencodeSessionId;
    if (!sessionId) throw new Error('Missing first session');
    const history = [
      {
        info: { id: 'u', sessionID: sessionId, role: 'user' },
        parts: [{ id: 'p', sessionID: sessionId, messageID: 'u', type: 'text', text: 'Draft a plan' }],
      },
      {
        info: { id: 'a', sessionID: sessionId, role: 'assistant', time: { completed: 1 } },
        parts: [{ id: 'answer', sessionID: sessionId, messageID: 'a', type: 'text', text: 'Plan ready' }],
      },
      {
        info: { id: 'latest', sessionID: sessionId, role: 'user' },
        parts: [{ id: 'new', sessionID: sessionId, messageID: 'latest', type: 'text', text: 'Review it' }],
      },
    ] as unknown as Messages;
    t.fake.sessionMessages = async () => history;
    const run = () => handoffWindow(t, repo.path, sessionId, history, 2);
    const pending = run();
    const worker = await entered.promise;
    expect(t.fake.sessions.find((s) => s.id === worker.sessionId)?.permission).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
    ]);
    expect(existsSync(worker.directory)).toBe(true);
    expect(requests).toBe(1);
    await attempts.abort(first.id);
    expect((await pending).statusCode).toBeGreaterThanOrEqual(400);
    expect(worker.signal.aborted).toBe(true);
    expect(t.fake.aborts).toContain(worker.sessionId);
    expect(existsSync(worker.directory)).toBe(false);
    t.fake.enqueue(script().hang());
    const next = await attempts.dispatchObjectAttempt({
      purpose: SessionPurpose.PlanningRevision,
      previousId: first.id,
      followUp: () => ({ agent: RoleBaseAgent.Planner, system: undefined, prompt: 'Revise' }),
    });
    expect(next.opencodeSessionId).toBe(sessionId);
    reply.resolve(handoffReply('迟到回复，不能覆盖当前任务。'));
    expect((await windowScope(t, repo.path, sessionId)).json().summary).toBeUndefined();
    const summaryText = '初稿完成，等待继续审阅当前设计。';
    t.fake.promptDocument = async () => handoffReply(summaryText);
    expect((await run()).json()).toMatchObject({ summaryText, state: { through: 2, generation: 1 } });
    const { body: detail } = await t.call(getAttemptContextOp, { id: next.id });
    expect(detail.summary).toMatchObject({ summaryText, uptoMessageId: 'a' });
    expect(detail.historyParts.system).toBeGreaterThan(0);
    expect(detail.historyParts.tools).toBeGreaterThan(0);
    const saved = () =>
      db.prepare('SELECT task_id,attempt_id FROM context_summaries WHERE session_id=?').get(sessionId);
    expect(saved()).toEqual({ task_id: task.id, attempt_id: next.id });
    await attempts.abort(next.id);
    await t.call(cancelTaskOp, { id: task.id });
    expect((await t.call(deleteTaskOp, { id: task.id })).status).toBe(204);
    expect(saved()).toBeUndefined();
  } finally {
    reply.resolve('released');
    db.close();
    await t.close();
  }
});
