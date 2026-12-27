import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  AssistantToolName,
  collaborationSourceOp,
  createBatchOp,
  createConversationOp,
  createDesignOp,
  createInitiativeOp,
  createScheduleOp,
  EntityKind,
  ErrorCode,
  getGitReviewOp,
  getScheduleOp,
  InboxKind,
  listCollaborationsOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  PermissionMode,
  resolveInboxOp,
  reviseDesignOutlineOp,
  runScheduleOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  startGitReviewOp,
  stopDesignOp,
  TranscriptEntryKind,
  updateSettingsOp,
  type WorkReference,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { requestApproval, runAssistantTurn, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { addProject, inboxOpens, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';

it('五类工作只计原件，按发起消息往返并按具体位置引用，其他讨论不能据此读取', async () => {
  const t = await createTestApp();
  try {
    const { repo, project } = await addProject(t, { files: { 'src/refund.ts': 'export const fee=0;' } });
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const design = await (
      await requestApproval(t, id, createDesignOp, { projectId, aiReviewEnabled: false }, { text: '生成设计' })
    )();
    const section = design.sections.find((s) => s.selected);
    const plan = await (
      await requestApproval(
        t,
        id,
        createInitiativeOp,
        { projectId, templateKey: 'tests_then_refactor', requirement: '核对退款', review: true },
        { text: '建计划' },
      )
    )();
    const schedule = await (
      await requestApproval(
        t,
        id,
        createScheduleOp,
        {
          projectId,
          workflowKey: 'code_review',
          requirement: '每周审查退款',
          frequency: { kind: 'weekly', weekdays: [1], time: '04:00' },
        },
        { text: '建定时' },
      )
    )();
    await writeFile(join(repo.path, 'src/refund.ts'), 'export const fee=2;');
    const approve = await requestApproval(
      t,
      id,
      startGitReviewOp,
      { id: projectId, target: { kind: 'worktree', main: true } },
      { text: '审查本地变更' },
    );
    t.fake.enqueue(
      script().callTool(McpToolName.SubmitFindings, {
        summary: '审查结果',
        findings: [
          {
            severity: 'major',
            category: 'correctness',
            path: 'src/refund.ts',
            line: 1,
            title: '金额精度',
            description: '退款分位取整',
          },
        ],
      }),
      { agent: 'aw-code-reviewer' },
    );
    const reviewId = (await approve()).id;
    const issue = (await t.call(getGitReviewOp, { reviewId })).body.findings[0];
    await repo.git('add', 'src/refund.ts');
    await repo.git('commit', '-m', 'change refund');
    for (const n of [1, 2])
      t.fake.enqueue(script().callTool(McpToolName.SubmitResult, { summary: '退款已复核' }), {
        title: `T-${n} · 代码审查`,
      });
    // 两个独立流程会在工作树准备后才请求模型。先等它们实际进入待验收，再核对失效引用没有发出请求。
    const batchReady = taskReaches(t, 'review');
    const batch = await (
      await requestApproval(
        t,
        id,
        createBatchOp,
        {
          projectId,
          workflowId: await workflowId(t, 'code_review'),
          requirementTemplate: '核对 {{target}}',
          targets: ['src/refund.ts'],
        },
        { text: '建批次' },
      )
    )();
    expect((await batchReady).id).toBe(batch.items[0]?.task?.id);
    const scheduledReady = taskReaches(t, 'review');
    const run = (await t.call(runScheduleOp, { id: schedule.id })).body.runs[0];
    expect((await scheduledReady).id).toBe(run?.task?.id);
    await t.fake.settled();
    const item = plan.items[0],
      task = batch.items[0]?.task;
    if (!section || !item || !issue || !task || !run) throw new Error('Missing position');
    const refs = [
      { kind: EntityKind.Design, id: design.id, targetKind: 'section', targetId: section.id },
      { kind: EntityKind.Initiative, id: plan.id, itemId: item.id },
      { kind: EntityKind.Schedule, id: schedule.id, runId: run.id },
      { kind: EntityKind.GitReview, id: reviewId, tab: 'findings', findingId: issue.id },
      { kind: EntityKind.Batch, id: batch.id, taskId: task.id },
    ] satisfies WorkReference[];
    const work = (await t.call(listCollaborationsOp, { id })).body.items;
    const { entries } = t.app.services.assistant.history(id);
    const prompts = entries.filter((e) => e.kind === TranscriptEntryKind.UserMessage);
    expect(prompts).toHaveLength(5);
    expect.soft(work).toHaveLength(5);
    for (const [n, { kind, id: entityId }] of refs.entries()) {
      const seq = prompts[n]?.seq;
      expect.soft(work.filter((v) => v.id === entityId)).toMatchObject([{ kind, conversationId: id, seq }]);
      expect
        .soft((await t.call(collaborationSourceOp, { kind, id: entityId })).body)
        .toEqual({ source: { conversationId: id, available: true, seq } });
    }
    const [listed] = await runAssistantTurn(t, id, script().callAppTool(AssistantToolName.ListRelatedWork, {}));
    expect.soft(listed?.result).toMatchObject({
      items: expect.arrayContaining(
        refs.map(({ kind, id }) => expect.objectContaining({ kind, id, href: expect.stringMatching(/^\//) })),
      ),
    });
    const send = (conversation: string, workRefs: WorkReference[]) =>
      t.call(sendAssistantMessageOp, {
        id: conversation,
        text: '核对选中位置',
        context: { page: AssistantPage.Home, params: {} },
        workRefs,
      });
    expect((await send(id, refs)).status).toBe(200);
    await t.fake.settled();
    const requests = t.fake.prompts.filter((p) => p.text.includes('核对选中位置'));
    expect(requests).toHaveLength(1);
    const input = requests[0]?.text;
    for (const fact of [section.id, item.id, item.key, run.id, issue.id, issue.title, task.id])
      expect(input).toContain(fact);
    const before = t.fake.prompts.length;
    const other = (await t.call(createConversationOp, { projectId })).body.id;
    expect((await send(other, refs)).status).toBe(404);
    for (const ref of [
      { kind: EntityKind.Batch, id: batch.id, taskId: run.task?.id ?? 'other' },
      { kind: EntityKind.Initiative, id: plan.id, itemId: item.key },
      { kind: EntityKind.Schedule, id: schedule.id, runId: 'foreign' },
      { kind: EntityKind.GitReview, id: reviewId, tab: 'findings', findingId: 'missing' },
      { kind: EntityKind.Design, id: design.id, targetKind: 'section', targetId: 'removed' },
    ] as const)
      expect((await send(id, [ref])).status).toBe(404);
    expect(t.fake.prompts).toHaveLength(before);
    const unrelated = await addProject(t);
    const foreign = (await t.call(createConversationOp, { projectId: unrelated.project.id })).body.id;
    await t.call(setConversationPermissionModeOp, { id: foreign, permissionMode: PermissionMode.Full });
    expect((await send(foreign, [{ kind: 'schedule', id: schedule.id }])).status).toBe(404);
    const paused = await runDeferredTool(t, foreign, 'schedules_pause', { id: schedule.id });
    expect.soft(paused).toMatchObject({ isError: true, body: { code: ErrorCode.McpToolNotAllowed } });
    expect((await t.call(getScheduleOp, { id: schedule.id })).body.status).toBe(schedule.status);
    await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
    expect(await runDeferredTool(t, id, 'schedules_pause', { id: schedule.id })).toMatchObject({
      isError: false,
      body: { status: 'paused' },
    });
    expect((await t.call(collaborationSourceOp, { kind: 'schedule', id: schedule.id })).body.source).toEqual({
      conversationId: id,
      seq: prompts[2]?.seq,
      available: true,
    });
  } finally {
    await t.close();
  }
});

it.each([EntityKind.Design, EntityKind.Initiative])(
  '%s 等待授权时相关工作和助手都能看到待处理请求，处理后清除',
  async (kind) => {
    const t = await createTestApp();
    try {
      const { project } = await addProject(t, { files: { 'src/refund.ts': 'export const fee=0;' } });
      const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
      const items = async () => (await t.call(listCollaborationsOp, { id })).body.items;
      const opened = inboxOpens(t, InboxKind.Permission);
      const ask = script().requestPermission('bash', ['cksum src/refund.ts']);
      let workId: string;
      if (kind === EntityKind.Design) {
        const create = await requestApproval(
          t,
          id,
          createDesignOp,
          { projectId: project.id, aiReviewEnabled: false },
          { text: '生成退款设计' },
        );
        workId = (await create()).id;
        t.fake.enqueue(ask.hang(), { agent: OPENCODE_AGENT_NAME.designer });
        expect((await t.call(reviseDesignOutlineOp, { id: workId, instruction: '梳理退款流程' })).status).toBe(200);
      } else {
        await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [createInitiativeOp.id] });
        t.fake.enqueue(ask.text('暂停拆解'), { agent: OPENCODE_AGENT_NAME.code_reviewer });
        const plan = await runDeferredTool(t, id, 'initiatives_create', {
          projectId: project.id,
          requirement: '梳理退款流程',
          allowedWorkflows: ['unit_tests'],
        });
        expect(plan.isError).toBe(false);
        workId = createInitiativeOp.output.parse(plan.body).id;
      }
      const { item } = await opened;
      expect.soft(await items()).toMatchObject([{ id: workId, attemptId: item.attemptId, inboxIds: [item.id] }]);
      const [listed] = await runAssistantTurn(t, id, script().callAppTool(AssistantToolName.ListRelatedWork, {}));
      expect.soft(listed?.result).toMatchObject({ items: [{ id: workId, pending: 1 }] });
      if (kind === EntityKind.Design) expect((await t.call(stopDesignOp, { id: workId })).status).toBe(200);
      else {
        expect((await t.call(resolveInboxOp, { id: item.id, response: { decision: 'reject' } })).status).toBe(200);
        await t.fake.settled();
      }
      expect(await items()).toMatchObject([{ id: workId, attemptId: null, inboxIds: [] }]);
    } finally {
      await t.close();
    }
  },
);
