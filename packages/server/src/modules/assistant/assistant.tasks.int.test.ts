import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  abortAssistantOp,
  cancelAssistantCallOp,
  collaborationSourceOp,
  confirmAssistantCallOp,
  createConversationOp,
  createSkillOp,
  createTaskOp,
  DeliveryStrategy,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  deliverTaskOp,
  EntityKind,
  ErrorCode,
  FRONTEND_WORKFLOW_KEY,
  finishFrontendTaskOp,
  getTaskOp,
  InboxKind,
  listCollaborationsOp,
  listConfirmationsOp,
  listTasksOp,
  listTaskTransfersOp,
  MCP_SESSION_ARG,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  PermissionMode,
  readWorkspaceFileOp,
  releaseDevelopmentWorkspaceOp,
  requestChangesOp,
  ServerEventType,
  sendAssistantMessageOp,
  startTaskOp,
  type TaskDetailDTO,
  TaskStatus,
  TranscriptEntryKind,
  transferTargetOp,
  transferTaskOp,
  updateProjectOp,
  updateSettingsOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import type { TestRepo } from '../../../test/helpers/git.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, workflowId } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

let t: TestApp;
let repo: TestRepo;
let conversationId: string;
let sessionId: string;
let input: { projectId: string; workflowId: string; requirement: string; start: false };
const HOME = { page: 'home', params: {} } as const;

beforeEach(async () => {
  t = await createTestApp();
  const added = await addProject(t, { checkCommand: null });
  const { project } = added;
  repo = added.repo;
  input = { projectId: project.id, workflowId: await workflowId(t, 'bugfix'), requirement: '修复问候语', start: false };
  conversationId = (await t.call(createConversationOp, {})).body.id;
  await t.call(sendAssistantMessageOp, { id: conversationId, text: '帮我修复', context: HOME });
  await t.fake.settled();
  const session = t.fake.sessions.find((item) => item.agent === OPENCODE_ASSISTANT_AGENT);
  if (session === undefined) throw new Error('Missing assistant session');
  sessionId = session.id;
});
afterEach(async () => {
  await t.close();
});

function withDatabase<T>(work: (db: DatabaseSync) => T): T {
  const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    return work(raw);
  } finally {
    raw.close();
  }
}

async function assistantTask(alwaysAllow: boolean): Promise<TaskDetailDTO> {
  if (alwaysAllow) await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [createTaskOp.id] });
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const result = await callTool(mcp, 'tasks_create', { ...input, [MCP_SESSION_ARG]: sessionId });
    expect(result.isError).toBe(false);
    if (alwaysAllow) return createTaskOp.output.parse(result.body);
    expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
    const confirmed = await t.call(confirmAssistantCallOp, { id: String(result.body.confirmation_id) });
    expect(confirmed.status).toBe(200);
    if (confirmed.body.result?.ok !== true) throw new Error('Task creation was not confirmed');
    await t.fake.settled();
    return createTaskOp.output.parse(confirmed.body.result.output);
  } finally {
    await mcp.close();
  }
}

function notifications() {
  return t.fake.prompts.filter((prompt) => prompt.sessionId === sessionId && prompt.text.includes('Task snapshot:'));
}

async function runToReview(task: TaskDetailDTO, settle = true): Promise<void> {
  const directory = `/${task.key}`;
  t.fake.enqueue(script().callTool('submit_result', { summary: '找到问候语根因' }), { title: '· 定位根因', directory });
  t.fake.enqueue(script().edit('greeting.txt', 'hello\n').callTool('submit_result', { summary: '修好了问候语' }), {
    title: '· 修复',
    directory,
  });
  t.fake.enqueue(script().callTool('submit_review', { verdict: 'pass', summary: '检查通过' }), {
    agent: 'aw-reviewer',
    directory,
  });
  const reviewed = waitForEvent(
    t.app.events,
    ServerEventType.TaskUpdated,
    (item) => item.id === task.id && item.status === TaskStatus.Review,
  );
  expect((await t.call(startTaskOp, { id: task.id })).status).toBe(200);
  await reviewed;
  if (settle) await t.fake.settled();
}

it.each([false, true])(
  '确认/总是允许（%s）在首次任务事件前持久化归属，待验收与真实交付结果只回到原对话',
  async (alwaysAllow) => {
    const other = (await t.call(createConversationOp, {})).body.id;
    await t.call(sendAssistantMessageOp, { id: other, text: '另一段对话', context: HOME });
    await t.fake.settled();
    const observed: unknown[] = [];
    const unsubscribe = t.app.events.subscribe((event) => {
      if (event.type === ServerEventType.TaskUpdated && event.data.status === TaskStatus.Draft) {
        observed.push(
          withDatabase((db) =>
            db.prepare('SELECT conversation_id FROM assistant_task_followups WHERE task_id = ?').get(event.data.id),
          ),
        );
      }
    });
    const task = await assistantTask(alwaysAllow);
    unsubscribe();
    expect(observed).toEqual([{ conversation_id: conversationId }]);
    expect((await t.call(listCollaborationsOp, { id: other })).body.items).toEqual([]);
    const summary = async () => (await t.call(listCollaborationsOp, { id: conversationId })).body.items;
    expect(await summary()).toMatchObject([
      { kind: EntityKind.Task, id: task.id, status: TaskStatus.Draft, seq: expect.any(Number) },
    ]);
    await runToReview(task);
    const [review] = await summary();
    if (review?.kind !== EntityKind.Task) throw new Error('Missing task');
    expect(review.status).toBe(TaskStatus.Review);
    expect(review.total).toBeGreaterThan(0);
    expect(review.done).toBe(review.total);
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0]?.text).toContain('"status": "review"');
    expect(notifications()[0]?.text).toContain('修好了问候语');
    expect(notifications()[0]?.text).toContain('"passed": true');
    expect(notifications()[0]?.text).toContain(`/tasks/${task.id}`);
    const delivered = await t.call(deliverTaskOp, { id: task.id, strategy: DeliveryStrategy.Squash });
    expect(delivered.status).toBe(200);
    expect(await summary()).toMatchObject([{ id: task.id, status: TaskStatus.Completed }]);
    await t.fake.settled();
    expect(notifications()).toHaveLength(2);
    expect(notifications()[1]?.text).toContain('"status": "completed"');
    expect(notifications()[1]?.text).toContain(delivered.body.lastDelivery?.commitSha);
    expect(
      t.fake.prompts.filter((p) => p.text.includes('Task snapshot:')).every((p) => p.sessionId === sessionId),
    ).toBe(true);
    // 重复状态事件没有新 task_events 行，不重复通知。
    t.app.events.publish({ type: ServerEventType.TaskUpdated, data: delivered.body });
    await t.fake.settled();
    expect(notifications()).toHaveLength(2);
  },
);

it('助手忙时排队，断线和重启后自动送达；未消费的真实事件也会补扫且不再重复', async () => {
  const task = await assistantTask(true);
  t.fake.enqueue(script().hang(), { agent: OPENCODE_ASSISTANT_AGENT });
  await t.call(sendAssistantMessageOp, { id: conversationId, text: '等一下', context: HOME });
  await runToReview(task, false);
  expect(notifications()).toEqual([]);
  expect(withDatabase((db) => db.prepare('SELECT count(*) AS count FROM assistant_outbox').get())).toEqual({
    count: 1,
  });
  t.fake.crash();
  const { dataDir, fake } = t;
  await t.close();
  // 模拟进程消失会结束在途回合；此时旧后端监听器已卸载，不消费待发消息。
  await fake.abort({ sessionId, directory: join(dataDir, 'assistant') });
  t = await createTestApp({ dataDir, fake });
  await t.fake.settled();
  expect(notifications()).toHaveLength(1);
  expect(notifications()[0]?.text).toContain('"status": "review"');
  await t.close();
  // 模拟任务事务已提交、进程尚未消费 task_events 就退出的持久化状态。
  withDatabase((db) =>
    db.prepare('UPDATE assistant_task_followups SET last_event_id = 0 WHERE task_id = ?').run(task.id),
  );
  t = await createTestApp({ dataDir, fake });
  await t.fake.settled();
  expect(notifications()).toHaveLength(2);
  await t.close();
  t = await createTestApp({ dataDir, fake });
  await t.fake.settled();
  expect(notifications()).toHaveLength(2);
  expect((await t.call(getTaskOp, { id: task.id })).body.status).toBe(TaskStatus.Review);
});

it('发送失败保留队列，下一条消息带回具体失败阶段和原因，不重新执行任务', async () => {
  input.workflowId = await workflowId(t, 'feature');
  const task = await assistantTask(true);
  t.fake.enqueue(script().hang(), { agent: OPENCODE_ASSISTANT_AGENT });
  await t.call(sendAssistantMessageOp, { id: conversationId, text: '稍后再说', context: HOME });
  const failed = waitForEvent(
    t.app.events,
    ServerEventType.TaskUpdated,
    (item) => item.id === task.id && item.status === TaskStatus.Failed,
  );
  await t.call(startTaskOp, { id: task.id });
  await failed;
  t.fake.failNextPrompt();
  await t.call(abortAssistantOp, { id: conversationId });
  await t.fake.settled();
  expect(withDatabase((db) => db.prepare('SELECT count(*) AS count FROM assistant_outbox').get())).toEqual({
    count: 1,
  });
  expect((await t.call(sendAssistantMessageOp, { id: conversationId, text: '任务怎么样', context: HOME })).status).toBe(
    200,
  );
  await t.fake.settled();
  expect(notifications()).toHaveLength(1);
  expect(notifications()[0]?.text).toContain('"failedPhase": "planning"');
  expect(notifications()[0]?.text).toContain(ErrorCode.AttemptNoResult);
  expect((await t.call(getTaskOp, { id: task.id })).body.status).toBe(TaskStatus.Failed);
  expect(t.fake.sessions.filter((session) => session.agent === 'aw-planner')).toHaveLength(1);
});

it('取消确认、界面创建的任务和已删除原对话都不会被跟进', async () => {
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const pending = await callTool(mcp, 'tasks_create', { ...input, [MCP_SESSION_ARG]: sessionId });
    await t.call(cancelAssistantCallOp, { id: String(pending.body.confirmation_id) });
    await t.fake.settled();
  } finally {
    await mcp.close();
  }
  expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
  const direct = (await t.call(createTaskOp, input)).body;
  await runToReview(direct);
  expect(notifications()).toEqual([]);
  const owned = await assistantTask(true);
  expect((await t.call(deleteConversationOp, { id: conversationId })).status).toBe(204);
  await runToReview(owned);
  expect(withDatabase((db) => db.prepare('SELECT count(*) AS count FROM assistant_task_followups').get())).toEqual({
    count: 0,
  });
  expect(notifications()).toEqual([]);
});

it('归属登记失败时创建整体回滚，不发布任务事件或开始工作', async () => {
  const published: string[] = [];
  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.TaskUpdated) published.push(event.data.id);
  });
  await expect(
    t.app.services.tasks.create({ ...input, start: true }, () => {
      throw new AppError(ErrorCode.AssistantConversationNotFound);
    }),
  ).rejects.toMatchObject({ code: ErrorCode.AssistantConversationNotFound });
  unsubscribe();
  expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
  expect(published).toEqual([]);
  expect(t.fake.sessions.map((session) => session.agent)).toEqual([OPENCODE_ASSISTANT_AGENT]);
});

it('确认卡片写明任务基于哪个分支：助手没指定时填上项目的默认分支，确认后照它创建（D215）', async () => {
  await repo.git('branch', 'dev');
  await t.call(updateProjectOp, { id: input.projectId, defaultBranch: 'dev' });
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const result = await callTool(mcp, 'tasks_create', { ...input, [MCP_SESSION_ARG]: sessionId });
    const [card] = (await t.call(listConfirmationsOp, { id: conversationId })).body.items;
    expect(card?.input.baseBranch).toBe('dev');
    const confirmed = await t.call(confirmAssistantCallOp, { id: String(result.body.confirmation_id) });
    if (confirmed.body.result?.ok !== true) throw new Error('Task creation was not confirmed');
    expect(createTaskOp.output.parse(confirmed.body.result.output).git.baseBranch).toBe('dev');
  } finally {
    await mcp.close();
  }
});

it('助手确认创建前端任务、继续修改同一分支并发起最终验收', async () => {
  input.workflowId = await workflowId(t, FRONTEND_WORKFLOW_KEY);
  const task = await assistantTask(false);
  await t.call(updateProjectOp, {
    id: input.projectId,
    preview: {
      command: 'node server.mjs',
      readyPath: '/',
      setupCommand: null,
      pages: ['/'],
      extraOrigins: [],
    },
  });
  t.fake.enqueue(script().edit('index.html', '<h1>订单</h1>').callTool('submit_result', { summary: '首版就绪' }), {
    title: '· 开发首版页面',
  });

  const reviewed = () =>
    waitForEvent(
      t.app.events,
      ServerEventType.TaskUpdated,
      (item) => item.id === task.id && item.status === TaskStatus.Review,
    );
  const first = reviewed();
  expect((await t.call(startTaskOp, { id: task.id })).status).toBe(200);
  await first;
  await t.fake.settled();
  expect((await t.call(getTaskOp, { id: task.id })).body.frontend).toEqual({ verified: false, rounds: [] });
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const feedback = '手机视口的订单按钮移到搜索框下方，左边缘对齐';
    const revision = await callTool(mcp, 'tasks_requestChanges', {
      id: task.id,
      reason: 'user',
      feedback,
      [MCP_SESSION_ARG]: sessionId,
    });
    expect(revision.body.status).toBe('needs_confirmation');
    t.fake.enqueue(
      script()
        .edit('index.html', '<h1>订单</h1><button>下载</button>')
        .callTool('submit_result', { summary: '首轮修改完成' }),
      { title: '· 界面修改 1' },
    );
    const second = reviewed();
    const confirmed = await t.call(confirmAssistantCallOp, { id: String(revision.body.confirmation_id) });
    if (confirmed.body.result?.ok !== true) throw new Error('Frontend revision was not confirmed');
    const running = requestChangesOp.output.parse(confirmed.body.result.output);
    expect(running.frontend?.rounds).toMatchObject([{ feedback, annotations: [], before: null }]);
    await second;
    await t.fake.settled();
    expect((await t.call(getTaskOp, { id: task.id })).body.git.branch).toBe(running.git.branch);

    const requested = await callTool(mcp, 'tasks_finishFrontend', {
      id: task.id,
      path: '/orders',
      [MCP_SESSION_ARG]: sessionId,
    });
    expect(requested.body.status).toBe('needs_confirmation');
    t.fake.enqueue(script().hang(), { title: '· 前端交付验收' });
    const final = await t.call(confirmAssistantCallOp, { id: String(requested.body.confirmation_id) });
    if (final.body.result?.ok !== true) throw new Error('Frontend verification was not confirmed');
    expect(finishFrontendTaskOp.output.parse(final.body.result.output).plan?.graph.nodes.at(-1)).toMatchObject({
      key: 'frontend_verify_1',
      acceptance: { checks: expect.arrayContaining([{ kind: 'browser', pages: ['/orders', '/'] }]) },
    });
  } finally {
    await mcp.close();
  }
});

it('从通用讨论确认交接，两次并发提交沿用同一草稿。删除来源和移动分支后仍从原提交独立完成', async () => {
  const id = conversationId;
  const request = { id, projectId: input.projectId, workflowId: input.workflowId };
  const { body: preview } = await t.call(transferTargetOp, request);
  expect(preview.roles.length).toBeGreaterThan(0);
  expect(preview.commit).toBe((await repo.git('rev-parse', 'HEAD')).trim());
  const seq = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq;
  if (!seq) throw new Error('Missing source');
  const source = { id, seq, requestId: 'first', revision: preview.revision, skills: [], workspaceFiles: [] };
  const payload = { source, task: input };
  const [a, b] = await Promise.all([t.call(transferTaskOp, payload), t.call(transferTaskOp, payload)]);
  expect(a.status, a.raw.body).toBe(201);
  expect(b.body.id).toBe(a.body.id);
  expect((await t.call(listTasksOp, {})).body.items).toHaveLength(1);
  expect((await t.call(listTaskTransfersOp, {})).body).toEqual([
    { taskId: a.body.id, seq, conversationId: id, title: input.requirement, status: TaskStatus.Draft, available: true },
  ]);
  await repo.git('commit', '--allow-empty', '-m', 'manual');
  expect(
    (await t.call(transferTaskOp, { ...payload, source: { ...source, requestId: 'different' } })).body,
  ).toMatchObject({ error: { code: ErrorCode.AssistantTransferChanged } });
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  expect((await t.call(listTaskTransfersOp, {})).body).toMatchObject([{ available: false }]);
  await runToReview(a.body);
  const task = (await t.call(getTaskOp, { id: a.body.id })).body;
  expect(task.git.baseCommit).toBe(preview.commit);
  expect(task.status).toBe(TaskStatus.Review);
  expect(await repo.git('status', '--porcelain')).toBe('');
});

it('开发交接保留所选文件、审批和 Skill 版本。更新后提示修订，不继承完全访问', async () => {
  const { projectId, workflowId } = input;
  const { body: c } = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Direct,
    permissionMode: PermissionMode.Full,
  });
  if (!c.workspace) throw new Error('Missing workspace');
  const id = c.id;
  const markdown = '---\nname: transfer-check\ndescription: verify\n---\nversion one';
  const { body: skill } = await t.call(createSkillOp, { source: markdown });
  const path = '修改 文件.ts';
  await writeFile(join(repo.path, path), 'draft');
  const workspaceId = c.workspace.id;
  const file = (await t.call(readWorkspaceFileOp, { id, workspaceId, path })).body;
  if (file.kind !== 'text') throw new Error('Missing workspace file');
  const ref = { workspaceId, path, version: file.version };
  await t.call(sendAssistantMessageOp, { id, text: '分析当前修改', context: HOME, skillIds: [skill.id] });
  await t.fake.settled();
  const { body: preview } = await t.call(transferTargetOp, { id, projectId, workflowId });
  expect(preview.changes).toContain(path);
  const seq = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq;
  if (!seq) throw new Error('Missing message');
  const source = {
    id,
    seq,
    requestId: 'transfer',
    revision: preview.revision,
    skills: [{ id: skill.id, name: skill.name, version: 1 }],
    workspaceFiles: [ref],
  };
  const task = { ...input, permissionMode: PermissionMode.Ask };
  const a = await t.call(transferTaskOp, { source, task });
  expect(a.status, a.raw.body).toBe(201);
  expect(a.body.permissionMode).toBe(PermissionMode.Ask);
  expect(a.body.skills).toEqual(source.skills);
  expect(a.body.attachments).toMatchObject([{ origin: { workspaceId, path } }]);
  const next = { ...source, requestId: 'second' };
  await t.call(updateSkillOp, { id: skill.id, source: markdown + ' revised' });
  expect((await t.call(transferTaskOp, { task, source: next })).body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid },
  });
  await writeFile(join(repo.path, path), 'new version');
  expect((await t.call(transferTaskOp, { task, source: { ...next, skills: [] } })).body).toMatchObject({
    error: { code: ErrorCode.WorkspaceFileChanged },
  });
  await t.call(deleteConversationOp, { id });
  expect((await t.request({ method: 'GET', url: `/attachments/${a.body.attachments[0]?.id}/content` })).body).toBe(
    'draft',
  );
  expect((await t.call(listTasksOp, {})).body.items).toHaveLength(1);
});

it('释放独立目录后仍可把原消息中的文件快照交给任务', async () => {
  const { projectId, workflowId } = input;
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, { projectId, kind: DevelopmentWorkspaceKind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  const path = 'README.md';
  const scope = { id, workspaceId: workspace.id, path };
  const file = (await t.call(readWorkspaceFileOp, scope)).body;
  if (file.kind !== 'text') throw new Error('Missing text');
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, {
    id,
    text: '参照原文',
    context: HOME,
    workspaceFiles: [{ workspaceId: workspace.id, path, version: file.version }],
  });
  await idle;
  const message = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  const attachment = message?.data.attachments?.[0];
  if (!message || !attachment) throw new Error('Missing snapshot');
  await runGit(
    [
      '-c',
      'user.name=aw-test',
      '-c',
      'user.email=aw-test@example.com',
      'commit',
      '--allow-empty',
      '-m',
      'retained version',
    ],
    { cwd: workspace.directory },
  );
  const retained = (await runGit(['rev-parse', 'HEAD'], { cwd: workspace.directory })).stdout;
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(204);
  await writeFile(join(repo.path, 'main-only.txt'), 'must not appear');
  const {
    body: { revision, ref, commit, changes },
  } = await t.call(transferTargetOp, { id, projectId, workflowId });
  expect({ ref, commit, changes }).toEqual({ ref: workspace.branch, commit: retained, changes: [] });
  for (const name of ['HEAD', '@', '@~1', '@{0}', 'HEAD^', 'ORIG_HEAD']) {
    const result = await t.call(transferTargetOp, { id, projectId, workflowId, ref: name });
    expect(result.raw.json().error.code).toBe(ErrorCode.AssistantTransferChanged);
  }
  expect((await t.call(transferTargetOp, { id, projectId, workflowId, ref: retained })).body.commit).toBe(retained);
  const transferred = await t.call(transferTaskOp, {
    source: { id, seq: message.seq, revision, requestId: 'history', skills: [], workspaceFiles: [] },
    task: { ...input, attachmentIds: [attachment.id] },
  });
  expect(transferred.status, transferred.raw.body).toBe(201);
  expect(transferred.body.attachments.map((item) => item.id)).toEqual([attachment.id]);
  expect(transferred.body.git.baseCommit).toBe(retained);
});

it('从开发对话切换分支后转任务使用当前工作区的提交', async () => {
  const { projectId, workflowId } = input;
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, { projectId, kind: DevelopmentWorkspaceKind.Direct });
  await repo.git('checkout', '-b', 'feature-demo');
  await writeFile(join(repo.path, 'demo.txt'), 'feature only');
  await repo.git('add', 'demo.txt');
  await repo.git('commit', '-m', 'new work');
  const head = (await repo.git('rev-parse', 'HEAD')).trim();
  // 与表单一致，默认选择留给工作区现场解析；用户指定 ref 才传这个字段。
  const preview = await t.call(transferTargetOp, { id, projectId, workflowId });
  expect(preview.status).toBe(200);
  await t.call(sendAssistantMessageOp, { id, text: 'transfer demo', context: HOME });
  await t.fake.settled();
  const seq = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq;
  if (!seq) throw new Error('Missing message');
  const created = await t.call(transferTaskOp, {
    source: { id, seq, revision: preview.body.revision, skills: [], workspaceFiles: [], requestId: 'demo' },
    task: input,
  });
  expect(created.status, created.raw.body).toBe(201);
  await runToReview(created.body);
  const task = (await t.call(getTaskOp, { id: created.body.id })).body;
  expect({
    ref: preview.body.ref,
    commit: preview.body.commit,
    changes: preview.body.changes,
    actualTaskBase: task.git.baseCommit,
  }).toEqual({ ref: 'feature-demo', commit: head, changes: [], actualTaskBase: head });
  if (!task.git.worktreePath) throw new Error('Missing task worktree');
  expect(await readFile(join(task.git.worktreePath, 'demo.txt'), 'utf8')).toBe('feature only');
});

it('独立工作区默认跟随 HEAD，分离时显示提交，切分支或分支移动须重核，手选旧基准保留', async () => {
  const { projectId, workflowId } = input;
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, { projectId, kind: DevelopmentWorkspaceKind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  await t.call(sendAssistantMessageOp, { id, text: '分析分支', context: HOME });
  await t.fake.settled();
  const seq = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq;
  if (!seq) throw new Error('Missing message');
  const target = { id, projectId, workflowId };
  const git = async (...args: string[]) =>
    (
      await runGit(['-c', 'user.name=aw-test', '-c', 'user.email=aw@example.com', ...args], {
        cwd: workspace.directory,
      })
    ).stdout;
  const preview = async (ref?: string) => (await t.call(transferTargetOp, { ...target, ref })).body;
  const create = (revision: string, ref?: string) =>
    t.call(transferTaskOp, {
      source: { id, seq, revision, ref, requestId: revision, skills: [], workspaceFiles: [] },
      task: input,
    });
  const initial = await preview();
  await git('checkout', '-b', 'v2-demo');
  expect((await create(initial.revision)).body).toMatchObject({ error: { code: ErrorCode.AssistantTransferChanged } });
  const before = await preview('v2-demo');
  await git('commit', '--allow-empty', '-m', 'new');
  const head = await git('rev-parse', 'HEAD');
  expect((await create(before.revision, 'v2-demo')).body).toMatchObject({
    error: { code: ErrorCode.AssistantTransferChanged, details: { ref: 'v2-demo', commit: head } },
  });
  const current = await preview();
  expect(current).toMatchObject({ ref: 'v2-demo', commit: head });
  await git('checkout', '--detach');
  const detached = await preview();
  expect(detached).toMatchObject({ ref: head, commit: head });
  expect((await create(detached.revision)).body.git.baseCommit).toBe(head);
  const older = await preview('main');
  expect(older).toMatchObject({ ref: 'main', commit: initial.commit });
  expect((await create(older.revision, 'main')).body.git.baseCommit).toBe(initial.commit);
  expect((await t.call(listTasksOp, {})).body.items).toHaveLength(2);
});

it('空白会话先预览项目基准，首次发起只有一张实体卡，旧交接无跟进记录仍能找到来源', async () => {
  const { projectId, workflowId } = input;
  const { body: preview } = await t.call(transferTargetOp, { projectId, workflowId });
  const id = (await t.call(createConversationOp, {})).body.id;
  const payload = {
    source: { id, requestId: 'blank', revision: preview.revision, skills: [], workspaceFiles: [] },
    task: input,
  };
  const { body: task, status } = await t.call(transferTaskOp, payload);
  expect(status).toBe(201);
  expect((await t.call(transferTaskOp, payload)).body.id).toBe(task.id);
  expect(t.app.services.assistant.history(id).entries).toMatchObject([
    { kind: TranscriptEntryKind.EntityRef, seq: 1, data: { id: task.id } },
  ]);
  expect((await t.call(listCollaborationsOp, { id })).body.items).toMatchObject([
    { id: task.id, seq: 1, title: task.title, done: 0, total: 0 },
  ]);
  withDatabase((db) => {
    db.prepare('delete from assistant_task_followups where task_id=?').run(task.id);
    db.prepare('delete from assistant_collaboration_sources where id=?').run(task.id);
  });
  expect((await t.call(listCollaborationsOp, { id })).body.items).toMatchObject([{ id: task.id, seq: 1 }]);
  expect((await t.call(collaborationSourceOp, { kind: EntityKind.Task, id: task.id })).body.source).toMatchObject({
    conversationId: id,
    available: true,
    seq: 1,
  });
});

it('整理清单只在任务可以保存时请求审批，执行中给出原因且不增加待处理', async () => {
  const task = await assistantTask(true);
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  const save = () =>
    callTool(mcp, 'requirements_replace', {
      id: task.id,
      items: [{ title: '核对问候语', expected: '返回中文问候语' }],
      [MCP_SESSION_ARG]: sessionId,
    });
  try {
    const draft = await save();
    expect(draft.body.status).toBe('needs_confirmation');
    await t.call(cancelAssistantCallOp, { id: String(draft.body.confirmation_id) });
    await t.fake.settled();
    const approvals = async () => (await t.call(listConfirmationsOp, { id: conversationId })).body.items;
    const cancelled = await approvals();

    t.fake.enqueue(script().hang(), { title: '· 定位根因', directory: `/${task.key}` });
    const started = waitForEvent(
      t.app.events,
      ServerEventType.TaskUpdated,
      (item) => item.id === task.id && item.status === TaskStatus.Running,
    );
    await t.call(startTaskOp, { id: task.id });
    await started;
    expect(await save()).toMatchObject({
      isError: true,
      body: {
        code: ErrorCode.RequirementsNotEditable,
        details: { status: TaskStatus.Running },
        hint: expect.stringContaining('chat'),
      },
    });
    expect(await approvals()).toEqual(cancelled);
  } finally {
    await mcp.close();
  }
});

it('任务引用从当前计划读取节点，失效位置不误指其他步骤', async () => {
  const task = await assistantTask(true);
  await runToReview(task);
  const node = (await t.call(getTaskOp, { id: task.id })).body.nodes[0];
  if (!node) throw new Error('Missing node');
  const ask = (nodeId: string) =>
    t.call(sendAssistantMessageOp, {
      id: conversationId,
      context: HOME,
      text: '这一步走到哪了？',
      workRefs: [{ kind: EntityKind.Task, id: task.id, nodeId }],
    });
  const before = t.fake.prompts.length;
  expect((await ask('other')).body).toMatchObject({ error: { code: ErrorCode.NodeNotFound } });
  expect(t.fake.prompts).toHaveLength(before);
  expect((await ask(node.id)).status).toBe(200);
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.text).toContain(`/tasks/${task.id}/nodes/${node.id}`);
  expect(t.fake.prompts.at(-1)?.text).toContain(node.title);
});

it('同一任务有两个问题仍只计一项，处理单个问题后不再显示它', async () => {
  const task = await assistantTask(true);
  const inbox = t.app.services.inbox;
  const create = (question: string) =>
    inbox.create({
      kind: InboxKind.Question,
      taskId: task.id,
      nodeId: null,
      attemptId: null,
      title: '需要你确认',
      payload: { question, blocking: true },
    });
  const first = create('目标分支？');
  const second = create('是否运行测试？');
  const items = async () => (await t.call(listCollaborationsOp, { id: conversationId })).body.items;
  const before = await items();
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({
    id: task.id,
    inboxIds: expect.arrayContaining([first.id, second.id]),
    questions: expect.arrayContaining([
      { id: first.id, title: '目标分支？', nodeId: null, payload: first.payload },
      { id: second.id, title: '是否运行测试？', nodeId: null, payload: second.payload },
    ]),
  });
  const all = (await t.call(listCollaborationsOp, {})).body.items;
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ id: task.id, inboxIds: expect.arrayContaining([first.id, second.id]) });
  if (all[0]?.kind !== 'task') throw new Error('Missing task');
  expect(all[0].questions.map((q) => q.payload)).toEqual([undefined, undefined]);
  inbox.resolve(first, { answer: 'main' });
  expect(await items()).toMatchObject([
    { id: task.id, inboxIds: [second.id], questions: [{ id: second.id, title: '是否运行测试？' }] },
  ]);
});

it('旧项目指向其他会话的受管检出，已释放来源不能借其解析转任务版本', async () => {
  const { projectId, workflowId } = input;
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, { projectId, kind: DevelopmentWorkspaceKind.Isolated });
  if (!workspace) throw new Error('No previous workspace');
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(204);
  const { project } = await addProject(t);
  const {
    body: { workspace: other },
  } = await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: DevelopmentWorkspaceKind.Isolated });
  if (!other?.branch) throw new Error('No other workspace');
  withDatabase((db) => {
    db.prepare('UPDATE projects SET repo_path=? WHERE id=?').run(other.directory, projectId);
    db.prepare('UPDATE assistant_workspaces SET repo_path=? WHERE id=?').run(other.directory, workspace.id);
  });
  const preview = await t.call(transferTargetOp, { id, projectId, workflowId, ref: other.branch });
  expect(preview.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
});
