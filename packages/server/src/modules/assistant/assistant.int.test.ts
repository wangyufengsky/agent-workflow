import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type AssistantConversationDTO,
  type AssistantPageRef,
  abortAssistantOp,
  createConversationOp,
  createInitiativeOp,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  deleteProjectOp,
  ErrorCode,
  getConversationOp,
  listAssistantFilesOp,
  listConfirmationsOp,
  listConversationsOp,
  listExternalMcpOp,
  listInitiativeTemplatesOp,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  startGitReviewOp,
  TranscriptEntryKind,
  type TranscriptPage,
  updateTeamIdentityOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';
import { OpencodeEventType, ToolCallStatus } from '../opencode/index.ts';

let t: TestApp;
const HOME: AssistantPageRef = { page: 'home', params: {} };

beforeEach(async () => {
  t = await createTestApp({ clock: createFakeClock(Date.UTC(2025, 9, 9, 20, 30, 0)), timeZone: 'Asia/Shanghai' });
});
afterEach(() => t.close());

async function newConversation(): Promise<AssistantConversationDTO> {
  return (await t.call(createConversationOp, {})).body;
}

/** Subscribe before acting (07 §4). */
const becomesIdle = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);

async function transcript(id: string): Promise<TranscriptPage> {
  const res = await t.request({ method: 'GET', url: `/assistant/conversations/${id}/transcript` });
  return JSON.parse(res.body);
}

async function say(id: string, text: string, context: AssistantPageRef = HOME) {
  const idle = becomesIdle(id);
  const res = await t.call(sendAssistantMessageOp, { id, text, context });
  await idle;
  return res;
}

describe('会话产物', () => {
  async function files(id: string) {
    const { entries } = await transcript(id);
    return entries.filter((e) => e.kind === TranscriptEntryKind.Attachment).map((e) => e.data);
  }

  async function development() {
    const { project, repo } = await addProject(t);
    const { body } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
    });
    return { id: body.id, directory: repo.path, outputs: t.app.services.assistant.filesDir(body.id) };
  }

  it('已绑定工作区也立即展示会话产物，同轮重复编辑与停止结算仍只有一张卡', async () => {
    const { id, directory, outputs } = await development();
    const path = join('结果', '报告.md');
    const target = relative(directory, join(outputs, path));
    const written = waitForEvent(
      t.app.events,
      ServerEventType.AssistantTranscript,
      (e) => e.conversationId === id && e.entries.some((item) => item.kind === TranscriptEntryKind.Text),
    );
    t.fake.enqueue(script().edit(target, '# 初稿').edit(target, '# 定稿').text('已写入').hang());
    await t.call(sendAssistantMessageOp, { id, text: '整理报告', context: HOME });
    await written;
    expect(await files(id)).toEqual([{ path }]);
    const idle = becomesIdle(id);
    await t.call(abortAssistantOp, { id });
    await idle;
    expect(await files(id)).toEqual([{ path }]);
  });

  it('仓库里绝对和相对路径的编辑都不生成附件，即使产物目录有同名文件', async () => {
    const { id, outputs } = await development();
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'README.md'), '副本');
    t.fake.enqueue(script().edit('README.md', '仓库源码').tool('edit', { filePath: 'README.md' }));
    await say(id, '更新仓库');
    expect(await files(id)).toEqual([]);
  });

  it('脚本写入会话目录后出现卡片，轮末也能收集没有原生写事件的改动', async () => {
    const { id, outputs } = await development();
    const path = '统计.csv';
    const stop = t.fake.subscribe((event) => {
      if (event.type === OpencodeEventType.Tool && event.status === ToolCallStatus.Running) {
        writeFileSync(join(outputs, path), event.tool === 'bash' ? '数量\n1' : '数量\n100');
      }
    });
    t.fake.enqueue(script().tool('bash', { command: 'python export.py' }));
    await say(id, '统计');
    expect(await files(id)).toEqual([{ path }]);
    t.fake.enqueue(script().tool('apply_patch', {}));
    await say(id, '补齐');
    stop();
    expect(await files(id)).toEqual([{ path }, { path, updated: true }]);
  });

  it('新轮次覆盖旧产物标记更新，未改动的轮次不重复出卡', async () => {
    const { id } = await newConversation();
    const path = '结论.txt';
    t.fake.enqueue(script().edit(path, '初稿'));
    await say(id, '写一份结论');
    await say(id, '解释结论');
    t.fake.enqueue(script().edit(path, '修改').edit(path, '修订完毕'));
    await say(id, '改写');
    expect(await files(id)).toEqual([{ path }, { path, updated: true }]);
  });
});

describe('助手对话（A-02、A-03）', () => {
  it('隔离开发回合只把实际检出标为工作目录，会话和项目页面仍可按项目标识定位', async () => {
    const { project, main, a, b } = await threeCheckouts(t);
    await say(b.id, '看下这里的修改', { page: 'project', params: { projectId: project.id } });
    const prompt = t.fake.prompts[0];
    expect(prompt?.text).toContain(`Session project: Project "${project.name}" (project id ${project.id}`);
    expect(prompt?.text).toContain(`the page of project "${project.name}" (project id ${project.id}`);
    expect(prompt?.system).toContain(`"directory":${JSON.stringify(b.directory)}`);
    expect(prompt?.system).toContain(b.initial.branch);
    for (const other of [main.directory, a.directory]) {
      expect(prompt?.system).not.toContain(other);
      expect(prompt?.system).not.toContain(JSON.stringify(other));
    }
  });

  it('会话项目独立于当前页面，删除后保留归属，通用对话保持无项目', async () => {
    const { project: a, repo: first } = await addProject(t);
    const { project: b, repo: second } = await addProject(t);
    const c = (await t.call(createConversationOp, { projectId: a.id })).body;
    const general = (await t.call(createConversationOp, {})).body;
    expect(c.projectId).toBe(a.id);
    expect(general.projectId).toBeNull();
    expect((await t.call(createConversationOp, { projectId: 'missing' })).status).toBe(404);
    await say(c.id, '在这个项目建任务', { page: 'project', params: { projectId: b.id } });
    expect(t.fake.prompts[0]?.text).toContain(`Session project: Project "${a.name}" (project id ${a.id}`);
    expect(t.fake.prompts[0]?.text).toContain(`the page of project "${b.name}" (project id ${b.id}`);
    expect(t.fake.prompts[0]?.text).not.toContain(first.path);
    expect(t.fake.prompts[0]?.text).not.toContain(second.path);
    expect(t.fake.prompts[0]?.system).not.toContain(first.path);
    expect(t.fake.prompts[0]?.system).not.toContain(second.path);
    expect((await t.call(deleteProjectOp, { id: a.id })).status).toBe(204);
    expect((await t.call(getConversationOp, { id: c.id })).body.projectId).toBe(a.id);
    await say(c.id, '继续', HOME);
    expect(t.fake.prompts[1]?.text).toContain(`Deleted project (project id ${a.id})`);
  });

  it('新建 → 列表 → 发送 → 消息流：对话以第一条消息的首行为标题', async () => {
    const c = await newConversation();
    t.fake.enqueue(script().text('明天是 10 月 11 日。'), { agent: OPENCODE_ASSISTANT_AGENT });
    await say(c.id, '明天几号？\n顺便列出项目');

    expect((await t.call(listConversationsOp, {})).body.items).toEqual([
      expect.objectContaining({ id: c.id, title: '明天几号？', busy: false }),
    ]);
    const { entries } = await transcript(c.id);
    expect(entries.map((e) => [e.kind, e.data])).toEqual([
      ['user_message', { text: '明天几号？\n顺便列出项目' }],
      ['text', { text: '明天是 10 月 11 日。', offset: 0 }],
    ]);
  });

  it('会话在助手目录中以 aw-assistant 运行，保留 bash 等授权规则，本轮数据写明时间、时区与页面，不注入界面模式', async () => {
    const { project } = await addProject(t);
    const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
    const c = await newConversation();
    await say(c.id, '这个任务怎么样了？', { page: 'task', params: { taskId: task.id } });

    expect(t.fake.sessions).toEqual([
      expect.objectContaining({
        directory: join(realpathSync(t.dataDir), 'assistant', 'files', c.id),
        agent: OPENCODE_ASSISTANT_AGENT,
        permission: ['bash', 'external_directory', 'webfetch', 'edit'].map((permission) => ({
          permission,
          pattern: '*',
          action: 'ask',
        })),
      }),
    ]);
    const [sent] = t.fake.prompts;
    expect(sent).toMatchObject({
      agent: OPENCODE_ASSISTANT_AGENT,
      text: expect.stringMatching(/^这个任务怎么样了？\n\n<turn_context>/),
    });
    expect(sent?.system).not.toContain('Asia/Shanghai');
    expect(sent?.text).toContain('2025-10-10T04:30:00+08:00 (Friday), time zone Asia/Shanghai (UTC+08:00)');
    expect(sent?.system).not.toMatch(/\b(?:interface|ui|simple|pro)\s+mode\b|\bui\.mode\b|界面模式|简单模式|专业模式/i);
    expect(sent?.text).toContain(`task ${task.key} "${task.title}" (task id ${task.id}`);
    expect(sent?.text).toContain(join(realpathSync(t.dataDir), 'assistant', 'files', c.id));
  });

  it('用户在任务的预览页签时，本轮数据写明所在的是预览页签（29 §2.6）', async () => {
    const { project } = await addProject(t);
    const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
    const c = await newConversation();
    await say(c.id, '这个页面为什么报错？', { page: 'task_preview', params: { taskId: task.id } });
    expect(t.fake.prompts[0]?.text).toContain(`the preview tab of task ${task.key} "${task.title}"`);
  });

  it('用户在团队的成员页时，本轮数据写明项目与成员（33 §5.3）', async () => {
    const { project } = await addProject(t);
    const c = await newConversation();
    await t.call(updateTeamIdentityOp, { id: project.id, email: 'zs@corp.com', displayName: '张三' });
    await say(c.id, '他这个月做了什么？', {
      page: 'team_member',
      params: { projectId: project.id, teamMember: 'zs@corp.com' },
    });
    expect(t.fake.prompts[0]?.text).toContain(
      `the team page of member zs@corp.com in project "${project.name}" (project id ${project.id}`,
    );
  });

  it('用户在需求计划页时，本轮数据写明需求计划、状态与阶段（34 §10）', async () => {
    const { project } = await addProject(t, { checkCommand: null });
    const { body: initiative } = await t.call(createInitiativeOp, {
      projectId: project.id,
      templateKey: 'tests_then_refactor',
      review: true,
      requirement: '整理订单模块',
    });
    const c = await newConversation();
    await say(c.id, '这个计划拆得怎么样？', { page: 'initiative', params: { initiativeId: initiative.id } });
    expect(t.fake.prompts[0]?.text).toContain(
      `the page of initiative I-1 "整理订单模块" (initiative id ${initiative.id}, status draft_ready, project "${project.name}"`,
    );
  });

  it('用户自己的 MCP（28 §4）：列出 opencode 报告的服务器与状态，不含应用自己的两个；opencode 没就绪时 OPENCODE_NOT_READY', async () => {
    t.fake.mcpServers.github = { status: 'failed', error: 'spawn npx ENOENT' };
    t.fake.mcpServers.calendar = { status: 'connected' };
    expect((await t.call(listExternalMcpOp, {})).body.items).toEqual([
      { name: 'calendar', status: 'connected', error: null },
      { name: 'github', status: 'failed', error: 'spawn npx ENOENT' },
    ]);

    t.fake.crash();
    expect((await t.call(listExternalMcpOp, {})).body).toMatchObject({ error: { code: ErrorCode.OpencodeNotReady } });
  });

  it('用户在组合模板的编辑页或某次 AI 审查时，本轮数据写明是哪一个（34 §15.6、27 §4）', async () => {
    const { project } = await addProject(t);
    const template = (await t.call(listInitiativeTemplatesOp, {})).body.items.find(
      (x) => x.key === 'tests_then_refactor',
    );
    writeFileSync(join(project.repoPath, 'README.md'), '改动');
    const { body: review } = await t.call(startGitReviewOp, { id: project.id, target: { kind: 'worktree' } });
    const c = await newConversation();

    await say(c.id, '这个模板适合什么？', {
      page: 'initiative_template',
      params: { templateKey: 'tests_then_refactor' },
    });
    expect(t.fake.prompts.at(-1)?.text).toContain(
      `the editor of initiative composition template "${template?.name}" (key tests_then_refactor, builtin`,
    );
    await say(c.id, '这些问题要紧吗？', { page: 'git_review', params: { gitReviewId: review.id } });
    expect(t.fake.prompts.at(-1)?.text).toContain(
      `the AI review of ${review.label} in the Git console of project "${project.name}" (review id ${review.id}`,
    );
  });

  it('设计、成员和任务中的明确位置缺失时拒绝发言', async () => {
    const { project } = await addProject(t);
    const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
    const { id } = await newConversation();
    const positions: AssistantPageRef[] = [
      { page: 'design_workbench', params: { designId: 'missing' } },
      { page: 'team_member', params: { projectId: project.id, teamMember: 'missing@example.org' } },
      { page: 'task', params: { taskId: task.id, artifactVersionId: '123e4567-e89b-42d3-a456-426614174000' } },
      { page: 'task', params: { taskId: task.id, testExecutionId: 'missing' } },
    ];
    for (const context of positions) {
      const response = await t.call(sendAssistantMessageOp, { id, text: '核对这条记录', context });
      expect(response.status, context.page).toBe(404);
      expect(response.body).toMatchObject({
        error: { code: context.page === 'design_workbench' ? ErrorCode.DesignNotFound : ErrorCode.NotFound },
      });
    }
    expect((await transcript(id)).entries).toEqual([]);
    expect(t.fake.prompts).toEqual([]);
  });

  it('所在页面指向不存在的任务时不发送（TASK_NOT_FOUND）', async () => {
    const c = await newConversation();
    const res = await t.call(sendAssistantMessageOp, {
      id: c.id,
      text: '看看',
      context: { page: 'task', params: { taskId: 'gone' } },
    });
    expect(res.body).toMatchObject({ error: { code: ErrorCode.TaskNotFound } });
    expect(t.fake.prompts).toEqual([]);
  });

  it('回复中再发送返回 ASSISTANT_BUSY；停止后对话空闲，消息流记为已中止', async () => {
    const c = await newConversation();
    t.fake.enqueue(script().hang(), { agent: OPENCODE_ASSISTANT_AGENT });
    await t.call(sendAssistantMessageOp, { id: c.id, text: '做件长事', context: HOME });

    const again = await t.call(sendAssistantMessageOp, { id: c.id, text: '还有', context: HOME });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: ErrorCode.AssistantBusy } });

    const idle = becomesIdle(c.id);
    await t.call(abortAssistantOp, { id: c.id });
    await idle;
    const { entries } = await transcript(c.id);
    expect(entries.at(-1)).toMatchObject({ kind: 'system', data: { event: 'aborted' } });
  });

  it('会话报错而没有随后的空闲事件时，本轮也结束：对话不再忙碌，可以再发消息', async () => {
    const c = await newConversation();
    t.fake.enqueue(script().error('ProviderAuthError', 'invalid api key', { idle: false }), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    await say(c.id, '你好');
    expect((await transcript(c.id)).entries.at(-1)).toMatchObject({ kind: 'error' });

    const res = await t.call(sendAssistantMessageOp, { id: c.id, text: '再试一次', context: HOME });
    expect(res.status).toBe(200);
  });

  it('权限请求出现在对话中，回复后会话继续', async () => {
    const c = await newConversation();
    t.fake.enqueue(script().requestPermission('bash', ['rm -rf build']).text('删好了'), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    const asked = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (d) => d.id === c.id && d.pendingPermissions.length === 1,
    );
    await t.call(sendAssistantMessageOp, { id: c.id, text: '删掉 build', context: HOME });
    const [request] = (await asked).pendingPermissions;
    if (request === undefined) throw new Error('no permission request');
    expect(request).toMatchObject({ permission: 'bash', patterns: ['rm -rf build'] });

    const idle = becomesIdle(c.id);
    const res = await t.call(replyAssistantPermissionOp, {
      id: c.id,
      permissionId: request.permissionId,
      reply: 'once',
    });
    expect(res.body.pendingPermissions).toEqual([]);
    await idle;
    expect(t.fake.permissionReplies).toEqual([{ permissionId: request.permissionId, reply: 'once' }]);
    expect((await transcript(c.id)).entries.at(-1)).toMatchObject({ kind: 'text', data: { text: '删好了' } });
  });

  it('写入对话文件目录的文件作为附件出现，删除对话时连同确认、消息流与文件一起删除', async () => {
    const c = await newConversation();
    t.fake.enqueue(script().edit('周报.md', '# 周报').callDeferredTool('projects_update', { id: 'p1', name: 'x' }), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    await say(c.id, '写一份周报');

    const { entries } = await transcript(c.id);
    expect(entries.filter((e) => e.kind === 'attachment').map((e) => e.data)).toEqual([{ path: '周报.md' }]);
    expect((await t.call(listAssistantFilesOp, { id: c.id })).body.items).toEqual([
      expect.objectContaining({ path: '周报.md', size: 8 }),
    ]);
    expect((await t.call(listConfirmationsOp, { id: c.id })).body.items).toHaveLength(1);

    const res = await t.call(deleteConversationOp, { id: c.id });
    expect(res.status).toBe(204);
    expect((await t.call(getConversationOp, { id: c.id })).body).toMatchObject({
      error: { code: ErrorCode.AssistantConversationNotFound },
    });
    expect(existsSync(join(realpathSync(t.dataDir), 'assistant', 'files', c.id))).toBe(false);
    expect(existsSync(join(t.dataDir, 'assistant', 'conversations', `${c.id}.jsonl`))).toBe(false);
  });
});

it('从文件末尾读取完整轮次，追加新回复不改变旧页游标', async () => {
  const { id } = await newConversation();
  const url = `/assistant/conversations/${id}/history`;
  const first = await t.request({ url });
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({ entries: [], lastSeq: 0, before: null });
  await say(id, '建立记录');
  const file = join(t.dataDir, 'assistant', 'conversations', `${id}.jsonl`);
  const entries = Array.from({ length: 40 }, (_, i) => [
    { kind: 'user_message', seq: 3 * i + 1, ts: 0, data: { text: `问题${i}` } },
    { kind: 'text', seq: 3 * i + 2, ts: 0, partId: `p${i}`, data: { text: '答'.repeat(30000), offset: 0 } },
    { kind: 'text', seq: 3 * i + 3, ts: 0, partId: `p${i}`, data: { text: '完', offset: 30000 } },
  ]).flat();
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const read = async (before?: number) => {
    const res = await t.request({ url: before === undefined ? url : `${url}?before=${before}` });
    expect(res.statusCode).toBe(200);
    return res.json<{ entries: TranscriptPage['entries']; lastSeq: number; before: number | null }>();
  };
  let page = await read();
  expect(page.lastSeq).toBe(120);
  expect(page.before).not.toBeNull();
  expect(page.entries.at(-1)?.data).toMatchObject({ text: `${'答'.repeat(30000)}完` });
  const ids = page.entries.map((entry) => entry.seq);
  writeFileSync(file, `${JSON.stringify({ kind: 'user_message', seq: 121, ts: 1, data: { text: '新消息' } })}\n`, {
    flag: 'a',
  });
  while (page.before !== null) {
    page = await read(page.before);
    ids.unshift(...page.entries.map((entry) => entry.seq));
  }
  expect(ids).toEqual(entries.filter((entry) => entry.seq % 3 !== 2).map((entry) => entry.seq));
  expect((await read()).lastSeq).toBe(121);
});
