import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantToolName,
  AttemptKind,
  AttemptStatus,
  createConversationOp,
  createDeckOp,
  DeckStatus,
  ErrorCode,
  generateDeckOp,
  getAssistantContextOp,
  getDeckOp,
  listAssistantMemoriesOp,
  listConfirmationsOp,
  listDevelopmentWorkspacesOp,
  listTasksOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  readDevelopmentProposal,
  ServerEventType,
  SlideLayout,
  sendAssistantMessageOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { controlledModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, workflowId } from '../../../test/helpers/tasks.ts';

it('K05 同一受管会话的大纲刚提交就生成正文，不拆开旧回执或重复写入', async () => {
  const title = '交付验证';
  const calls: string[] = [];
  let writing = false;
  const endpoint = await startContinuityModel((body) => {
    if (body.model !== 'primary' || !body.tools?.length) return 'title';
    const name = writing ? 'agent-workflow_submit_slide' : 'agent-workflow_submit_outline';
    if (calls.includes(name) || !body.tools.some((t) => t.function.name === name)) return 'done';
    calls.push(name);
    const layout = SlideLayout.Cover;
    return [
      {
        name,
        args: writing
          ? { page: 1, content: { layout, title, subtitle: '核对回执' } }
          : {
              title,
              understanding: { audience: '同事', duration: '1 分钟', assumptions: [] },
              slides: [{ layout, title, points: ['核对回执'] }],
            },
      },
    ];
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.contextEngine': true,
    });
    const ended = (kind: AttemptKind) =>
      waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        (d) => d.attempt.kind === kind && d.attempt.endedAt !== null,
        40000,
      );
    const outline = ended(AttemptKind.DeckOutline);
    const { body: deck } = await t.call(createDeckOp, { brief: '写一页交付验证说明', slideCount: 1 });
    const first = (await outline).attempt;
    expect(first.status).toBe(AttemptStatus.Succeeded);
    writing = true;
    const slides = ended(AttemptKind.DeckSlides);
    await t.call(generateDeckOp, { id: deck.id });
    const next = (await slides).attempt;
    expect(next.error).toBeNull();
    expect(next.status).toBe(AttemptStatus.Succeeded);
    const session = t.app.services.attempts.get(first.id).opencodeSessionId;
    expect(session).toBeTruthy();
    expect(t.app.services.attempts.get(next.id).opencodeSessionId).toBe(session);
    const result = (await t.call(getDeckOp, { id: deck.id })).body;
    expect(result.status).toBe(DeckStatus.Ready);
    expect(result.runs).toHaveLength(2);
    expect(result.slides.map((s) => s.content)).toEqual([expect.objectContaining({ title })]);
    expect(calls).toEqual(['agent-workflow_submit_outline', 'agent-workflow_submit_slide']);
    expect(endpoint.errors).toEqual([]);
  } finally {
    await t.close();
    await endpoint.close();
  }
});

const clock = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.GetCurrentTime;
it('@opencode 受管首发和同一用户轮的续发都核算 SDK 实际消息和定义，仍完成下一步', async () => {
  const marker = randomUUID();
  const text = '仅用 get_current_time 核对时间，给出结论。更正：不允许自动退款。' + marker;
  let count = 0;
  const endpoint = await startContinuityModel((body) => {
    if (body.model !== 'primary' || !body.tools?.length || !JSON.stringify(body.messages).includes(marker))
      return 'title';
    count++;
    if (count === 1) return [{ name: clock, args: {} }];
    return '已核实时间，无退款。';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.defaultModel': controlledModel,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.contextEngine': true,
    });
    const { id } = (await t.call(createConversationOp, { title: '受管请求' })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    expect(
      (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
    ).toBe(200);
    await idle;
    const detail = (await t.call(getAssistantContextOp, { id })).body;
    const sent = endpoint.requests.flatMap((body, i) =>
      body.tools?.length && JSON.stringify(body.messages).includes(marker)
        ? [
            {
              ...endpoint.wire[i],
              toolBytes: Buffer.byteLength(JSON.stringify(body.tools)),
              tools: body.tools.length,
              hasClock: body.tools.some((t) => t.function.name === clock),
              restriction: JSON.stringify(body.messages).includes(text),
              result: body.messages.some((m) => m.role === 'tool' && m.tool_call_id),
            },
          ]
        : [],
    );
    if (process.env.AW_WIRE_EVIDENCE)
      await writeFile(process.env.AW_WIRE_EVIDENCE, JSON.stringify({ sent, budget: detail.budget }, null, 2));
    expect(endpoint.errors).toEqual([]);
    expect(t.app.services.assistant.get(id).usage.latest?.status).toBe('completed');
    expect(
      t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.ToolResult),
    ).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.result).toBe(true);
    expect(detail.compactionRequests).toBe(0);
    const limit = 88000 - 3000;
    for (const row of sent) {
      expect(row).toMatchObject({ hasClock: true, restriction: true, hasPrivateHeader: false });
      expect(row.toolBytes).toBeLessThanOrEqual(20000 * 3);
      expect(Math.ceil((row.bytes ?? Infinity) / 3)).toBeLessThanOrEqual(0.45 * limit);
    }
    expect(detail.measuredInput).toBe(120);
    expect(detail.budget?.window?.delivery).toBe('sent');
    expect(detail.lastSent?.window?.requestId).toEqual(detail.budget?.window?.requestId);
    const b = detail.lastSent;
    if (!b?.window) throw new Error('Missing delivery');
    expect(
      b.systemTokens +
        b.dialogueTokens +
        b.toolOutputTokens +
        b.summaryTokens +
        b.mediaTokens +
        b.externalTokens +
        b.toolTokens +
        (b.otherTokens ?? 0),
    ).toBe(b.after);
    expect(b.otherTokens).toBeGreaterThan(0);
    expect(detail.projection?.map((p) => p.kind)).toEqual(['protected', 'original']);
    expect(detail.messages.filter((m) => m.sent).map((m) => m.id)).toEqual(detail.projection?.map((p) => p.messageId));
    expect(detail.projection?.at(-1)?.messageId).not.toEqual(detail.messages.at(-1)?.id);
    expect(JSON.stringify(detail)).not.toContain(clock + ' {}');
    expect(detail.budget?.limit).toBe(limit);
    expect(detail.budget?.toolTokens).toBe(Math.ceil((sent[1]?.toolBytes ?? 0) / 3));
    expect(detail.budget?.after).toBe(Math.ceil((sent[1]?.bytes ?? 0) / 3));
  } finally {
    await t.close();
    await endpoint.close();
  }
});

it('@opencode K10 通用对话首步保留系统要求的开发提议，确认前不创建工作区或修改文件', async () => {
  const marker = randomUUID();
  const text = '请把 README.md 第一行标题改为报表导出，保留其余内容。' + marker;
  const suggest = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment;
  const sent: { instructed: boolean; available: boolean; result: boolean }[] = [];
  const endpoint = await startContinuityModel((body) => {
    const messages = JSON.stringify(body.messages);
    if (body.model !== 'primary' || !body.tools?.length || !messages.includes(marker)) return 'title';
    const available = body.tools.some((t) => t.function.name === suggest);
    sent.push({
      instructed: body.messages.some((m) => m.role === 'system' && JSON.stringify(m).includes(suggest)),
      available,
      result: body.messages.some((m) => m.role === 'tool' && m.tool_call_id),
    });
    if (available && sent.length === 1)
      return [{ name: suggest, args: { requirement: text, recommendation: 'direct', reason: '只改标题' } }];
    return '确认在当前工作区本地修改吗？';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { project, repo } = await addProject(t);
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
    await idle;
    expect(endpoint.errors).toEqual([]);
    expect(sent[0]).toEqual({ instructed: true, available: true, result: false });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.result).toBe(true);
    const entry = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.ToolResult);
    expect(entry?.data.tool).toBe(suggest);
    expect(readDevelopmentProposal(entry?.data.output ?? '')).toMatchObject({ projectId, requirement: text });
    expect((await t.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
    expect(await repo.git('status', '--porcelain')).toBe('');
  } finally {
    await t.close();
    await endpoint.close();
  }
});

it('@opencode K10 当前技能点名的工具在下一步可用，记忆仅进入确认', async () => {
  const content = '交付代号为 ' + randomUUID();
  const create = MCP_ASSISTANT_TOOL_PREFIX + 'memory_create';
  const sent: { skill: boolean; named: boolean; available: boolean }[] = [];
  const endpoint = await startContinuityModel((body) => {
    if (body.model !== 'primary' || !body.tools?.length || !JSON.stringify(body.messages).includes(content))
      return 'title';
    const skill = body.tools.some((t) => t.function.name === 'skill');
    const named = body.messages.some((m) => m.role === 'tool' && JSON.stringify(m).includes(create));
    const available = body.tools.some((t) => t.function.name === create);
    sent.push({ skill, named, available });
    if (sent.length === 1 && skill) return [{ name: 'skill', args: { name: SkillName.AssistantMemory } }];
    if (sent.length === 2 && named && available) return [{ name: create, args: { scope: 'project', content } }];
    return '请确认提议。';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { project } = await addProject(t);
    const projectId = project.id;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    await t.call(sendAssistantMessageOp, {
      id,
      text: '请记住，仅限这个项目，' + content,
      context: { page: AssistantPage.Home, params: {} },
    });
    await idle;
    expect(endpoint.errors).toEqual([]);
    expect(sent[0]?.skill).toBe(true);
    expect(sent[1]).toMatchObject({ named: true, available: true });
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual([]);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([{ input: { projectId, content } }]);
  } finally {
    await t.close();
    await endpoint.close();
  }
});

it('@opencode K10 明确创建普通任务时查询流程和项目后可直接申请确认，确认前无仓库改动', async () => {
  const marker = randomUUID();
  const list = MCP_ASSISTANT_TOOL_PREFIX + 'workflows_list';
  const get = MCP_ASSISTANT_TOOL_PREFIX + 'projects_get';
  const create = MCP_ASSISTANT_TOOL_PREFIX + 'tasks_create';
  const actions = ['skill', list, get, create];
  const sent: {
    step: string;
    available: boolean;
    count: number;
    create: boolean;
    scoped: boolean;
    instructed: boolean;
    previous: boolean;
  }[] = [];
  let projectId = '';
  let bugfix = '';
  const requirement = '修复文本中的错字，保留换行。';
  const endpoint = await startContinuityModel(
    ({ model, messages, tools }) => {
      if (model !== 'primary' || !JSON.stringify(messages).includes(marker)) return 'title';
      const names = (tools ?? []).map((t) => t.function.name);
      const step = actions[sent.length] ?? 'done';
      const instructed = messages.some(
        (m) =>
          m.role === 'system' &&
          JSON.stringify(m.content).includes('Leave repository inspection and test execution to the task'),
      );
      const prior = actions[sent.length - 1];
      const call = messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.function.name === prior);
      const result = call && messages.find((m) => m.role === 'tool' && m.tool_call_id === call.id);
      const payload = JSON.stringify(result?.content ?? '');
      const scoped =
        prior === 'skill' && /do not use shell commands or read local files to prepare a confirmation/i.test(payload);
      const previous =
        Boolean(result) &&
        (prior === list ? payload.includes(bugfix) : prior === get ? payload.includes(projectId) : true);
      const available = names.includes(step);
      sent.push({ step, available, count: names.length, create: names.includes(create), scoped, instructed, previous });
      if (!available) return '请核对任务确认状态。';
      if (step === 'skill') return [{ name: step, args: { name: SkillName.TaskRequirement } }];
      if (step === list) return [{ name: step, args: {} }];
      if (step === get) return [{ name: step, args: { id: projectId } }];
      return [{ name: create, args: { projectId, workflowId: bugfix, requirement, start: false } }];
    },
    88000,
    8192,
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { project, repo } = await addProject(t);
    projectId = project.id;
    bugfix = await workflowId(t, 'bugfix');
    const { id } = (await t.call(createConversationOp, {})).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    const text = `在「${project.name}」开始一个普通的修 Bug 任务，${requirement}由我确认创建，等待我验收，不要合并或重试。${marker}`;
    await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Project, params: { projectId } } });
    await idle;
    if (process.env.AW_TASK_MENU_EVIDENCE)
      await writeFile(process.env.AW_TASK_MENU_EVIDENCE, JSON.stringify(sent, null, 2));
    expect(endpoint.errors).toEqual([]);
    expect(sent[1]?.scoped).toBe(true);
    expect(sent.map((row) => row.instructed)).toEqual([true, true, true, true, true]);
    expect(sent.slice(1).every((row) => row.previous)).toBe(true);
    expect(sent.filter((row) => row.available).map((row) => row.step)).toEqual(actions);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([
      { operationId: 'tasks.create', status: 'pending', input: { projectId, workflowId: bugfix, requirement } },
    ]);
    expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
    expect(await repo.git('status', '--porcelain')).toBe('');
  } finally {
    await t.close();
    await endpoint.close();
  }
});

async function previewRequests(explicit: boolean) {
  const marker = randomUUID();
  const recall = MCP_ASSISTANT_TOOL_PREFIX + 'recall';
  const preview = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.ReadBrowser;
  const query = AssistantToolName.ReadBrowser;
  const load = [preview];
  const sent: { loaded: boolean; recall: boolean; last: string; separate: boolean }[] = [];
  const endpoint = await startContinuityModel(({ model, messages, tools }) => {
    if (model !== 'primary' || !JSON.stringify(messages).includes(marker)) return 'title';
    const names = (tools ?? []).map((tool) => tool.function.name);
    const last = JSON.stringify(messages.findLast((m) => m.role === 'tool')?.content ?? '');
    const separate = messages.some(
      (m) => m.role === 'system' && /query.*load.*separate calls/i.test(String(m.content)),
    );
    sent.push({ loaded: names.includes(preview), recall: names.includes(recall), last, separate });
    if (explicit) {
      if (sent.length === 1 && names.includes(preview)) return [{ name: preview, args: {} }];
      return '请先选择预览。';
    }
    if (sent.length === 1) return [{ name: recall, args: { query, load } }];
    if (sent.length === 2) return [{ name: recall, args: { query } }];
    if (sent.length === 3 && last.includes(preview)) return [{ name: recall, args: { load } }];
    if (sent.length === 4 && names.includes(preview)) return [{ name: preview, args: {} }];
    return '请先选择预览。';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { id } = (await t.call(createConversationOp, {})).body;
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && !!c.usage.latest,
      40000,
    );
    await t.call(sendAssistantMessageOp, {
      id,
      text: (explicit ? '请只读我当前打开的任务预览，核对标题。' : '我选中的页面上有什么内容？') + marker,
      context: { page: AssistantPage.Home, params: {} },
    });
    await idle;
    expect(endpoint.errors).toEqual([]);
    return sent;
  } finally {
    await t.close();
    await endpoint.close();
  }
}

it('@opencode K10 明确要求当前预览时首发即有读取工具，实际分发检查用户绑定', async () => {
  const sent = await previewRequests(true);
  expect(sent[0]?.loaded).toBe(true);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.last).toContain(ErrorCode.BrowserNotOpen);
});

it('@opencode K10 发现与加载互斥，参数错误后可分步加载，实际调用仍检查绑定', async () => {
  const sent = await previewRequests(false);
  const preview = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.ReadBrowser;
  expect(sent[0]?.recall).toBe(true);
  expect(sent[1]?.last).toContain(ErrorCode.ValidationFailed);
  expect(sent[2]?.last).toContain(preview);
  expect(sent.slice(0, 4).map((row) => row.loaded)).toEqual([false, false, false, true]);
  expect(sent[4]?.last).toContain(ErrorCode.BrowserNotOpen);
  expect(sent[0]?.separate).toBe(true);
});
