import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SkillName } from '@aw/builtin';
import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantPage,
  abortAssistantOp,
  builtinSkillId,
  createConversationOp,
  createSkillOp,
  ErrorCode,
  MCP_APP_TOOLS,
  McpToolName,
  RECALL_PAGE_MAX_CHARS,
  ServerEventType,
  SKILL_SELECTION_MAX,
  sendAssistantMessageOp,
  setProjectSkillBindingOp,
  startTaskOp,
  TaskStatus,
  USER_SKILL_MAX_CHARS,
  USER_SKILL_PROMPT_MAX_BYTES,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, taskReaches } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});

const workflow = ARTIFACT_WORKFLOW_KEY;
const source = (name: string, body: string) => `---\nname: ${name}\ndescription: 必须核对${name}\n---\n${body}`;

it('五份大包按固定版本分页读取，助手手选为必读，任务角色按需加载', async () => {
  const { project } = await addProject(t);
  const skillIds: string[] = [];
  const padding = 'q'.repeat(USER_SKILL_MAX_CHARS - 128);
  for (let i = 0; i < SKILL_SELECTION_MAX; i++) {
    const saved = await t.call(createSkillOp, { source: source(`procedure-${i}`, `${padding}END_${i}`) });
    expect(saved.status).toBe(201);
    skillIds.push(saved.body.id);
  }
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  const tail = { name: 'procedure-0', action: 'load', offset: padding.length };
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, tail));
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, {
    id,
    text: '按规范生成报告',
    skillIds,
    context: { page: AssistantPage.Home, params: {} },
  });
  await done;
  const assistant = t.fake.prompts.at(-1)?.system;
  await t.call(setProjectSkillBindingOp, { projectId: project.id, workflowKey: workflow, skillIds });
  const task = await createTask(t, { projectId: project.id, workflow, start: false });
  t.fake.enqueue(
    script()
      .callTool(McpToolName.UserSkill, tail)
      .callTool('write_task_text', { file: 'report.md', text: '# 结果' })
      .callTool('submit_result', { summary: '报告' }),
    { title: '生成首版产物' },
  );
  const review = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await review;
  const role = t.fake.prompts.at(-1)?.system;
  expect(assistant).toContain('nextOffset');
  expect(role).not.toContain('Required: procedure-');
  for (const prompt of [assistant, role]) {
    if (!prompt) throw new Error('Missing model prompt');
    expect(Buffer.byteLength(prompt)).toBeLessThan(16_384);
    expect(prompt).not.toContain('END_');
  }
  for (let i = 0; i < SKILL_SELECTION_MAX; i++) {
    expect(assistant).toContain(`Required: procedure-${i} (v1) — 必须核对procedure-${i}`);
    expect(role).toContain(`Optional: procedure-${i} — 必须核对procedure-${i}`);
  }
  expect(t.fake.toolCalls.filter((c) => c.name === McpToolName.UserSkill).map((c) => c.result)).toMatchObject([
    { version: 1, content: 'END_0' },
    { version: 1, content: 'END_0' },
  ]);
});

it('旧任务只有单文件正文快照，仍能加载分页和结尾', async () => {
  const { project } = await addProject(t);
  const task = await createTask(t, { projectId: project.id, workflow, start: false });
  const name = 'legacy-guide';
  const body = `${'规'.repeat(RECALL_PAGE_MAX_CHARS * 3)}OLD_FINAL`;
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  try {
    db.prepare('UPDATE tasks SET skills = ? WHERE id = ?').run(
      JSON.stringify([{ id: randomUUID(), name, version: 7, body }]),
      task.id,
    );
  } finally {
    db.close();
  }
  t.fake.enqueue(
    script()
      .callTool(McpToolName.UserSkill, { action: 'load', name })
      .callTool(McpToolName.UserSkill, { action: 'load', name, offset: RECALL_PAGE_MAX_CHARS * 3 })
      .callTool('write_task_text', { file: 'report.md', text: '# 结果' })
      .callTool('submit_result', { summary: '报告' }),
    { title: '生成首版产物' },
  );
  const review = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await review;
  expect(t.fake.toolCalls.slice(0, 2).map((c) => c.result)).toMatchObject([
    {
      version: 7,
      totalChars: body.length,
      nextOffset: RECALL_PAGE_MAX_CHARS,
      nextCall: { action: 'load', name, offset: RECALL_PAGE_MAX_CHARS },
      files: [],
    },
    { version: 7, content: 'OLD_FINAL' },
  ]);
  expect(t.fake.prompts.at(-1)?.system).not.toContain('OLD_FINAL');
});

it('中等大小的多份包共用预算，小上下文的用户包和内置包仍可按本轮选择读取', async () => {
  const names = ['first', 'second', 'third'];
  const skillIds: string[] = [];
  for (const name of names) {
    const { body: skill } = await t.call(createSkillOp, { source: source(name, `${'指'.repeat(1800)}${name}`) });
    skillIds.push(skill.id);
  }
  const send = async (model: string, ids: string[]) => {
    const {
      body: { id },
    } = await t.call(createConversationOp, { modelPreference: { model, variant: null } });
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const result = await t.call(sendAssistantMessageOp, {
      id,
      text: '校对',
      skillIds: ids,
      context: { page: AssistantPage.Home, params: {} },
    });
    expect(result.status).toBe(200);
    await done;
    const system = t.fake.prompts.at(-1)?.system;
    if (!system) throw new Error('Missing model prompt');
    return system;
  };
  const full = await send('opencode/fake-model', skillIds);
  expect(full).toContain('指first');
  expect(full).toContain('Required: third (v1)');
  expect(full).not.toContain('指third');
  expect(Buffer.byteLength(full)).toBeLessThan(USER_SKILL_PROMPT_MAX_BYTES + 2_048);
  const builtin = SkillName.TaskRequirement;
  const mixed = await send('opencode/fake-model', [...skillIds.slice(0, 2), builtinSkillId(builtin)]);
  expect(mixed).toContain('指first');
  expect(mixed).toContain('指second');
  expect(mixed).toContain('# Writing the requirement');
  const chosen = [...skillIds.slice(0, 1), builtinSkillId(builtin)];
  const model = t.fake.models[1];
  if (!model) throw new Error('Missing second model');
  model.inputBudget = 2_000;
  t.fake.enqueue(
    script()
      .callAppTool(McpToolName.UserSkill, { action: 'load', name: 'first' })
      .callAppTool(McpToolName.UserSkill, { action: 'load', name: builtin })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: builtin }),
  );
  const narrow = await send('opencode/fake-model-2', chosen);
  expect(narrow).not.toMatch(/指first|# Writing the requirement/);
  expect(narrow).toContain('Required: first (v1)');
  expect(narrow).toContain(`Required built-in guide: ${builtin} (v1)`);
  expect(narrow).not.toContain(`Required: ${builtin}`);
  expect(narrow).toMatch(/Required user packages? via user_skill/);
  expect(narrow).toContain('app_tools describe');
  expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
    { content: expect.stringContaining('指first') },
    { code: ErrorCode.McpToolNotAllowed },
    { guide: expect.stringContaining('# Writing the requirement') },
  ]);
  const builtinOnly = await send('opencode/fake-model', [builtinSkillId(SkillName.DesignGitReview)]);
  expect(builtinOnly).toContain('gitReviews_get');
  expect(builtinOnly).not.toContain('agent-workflow-app_');
});

it('旧快照的全量工具成本不会挤掉本轮必读包，仍保留旧工具返回正文的占用', async () => {
  const model = 'opencode/fake-model';
  const { body: skill } = await t.call(createSkillOp, {
    source: source('current', `BEGIN_${'文'.repeat(1000)}_REQUIRED_END`),
  });
  const {
    body: { id },
  } = await t.call(createConversationOp, { modelPreference: { model, variant: null } });
  const context = { page: AssistantPage.Home, params: {} };
  const send = () => t.call(sendAssistantMessageOp, { id, text: '读取当前流程', context, skillIds: [skill.id] });
  t.fake.enqueue(script().hang());
  t.fake.enqueue(script().hang());
  t.fake.enqueue(script().text('完成'));
  const oldSnapshot = async (toolOutputTokens: number) => {
    const { sessionId, directory } = t.app.services.assistant.contextSource(id);
    const usage = 119000;
    const response = await t.app.server.inject({
      method: 'POST',
      url: '/internal/context/budget',
      headers: { authorization: `Bearer ${t.app.mcpToken}` },
      payload: {
        ownerId: id,
        sessionId,
        directory,
        model,
        before: usage,
        after: usage,
        limit: 120000,
        systemTokens: 100,
        toolTokens: usage - 200 - toolOutputTokens,
        externalTokens: 0,
        mediaTokens: 0,
        summaryTokens: 0,
        dialogueTokens: 100,
        toolOutputTokens,
        outputReserve: 8192,
        cacheRead: 0,
        bytesPerToken: 4,
        calibrated: true,
        overBudgetWarning: false,
        receipt: { sent: [], folded: [], protected: [], summarized: [], anchor: null, summaryText: null },
      },
    });
    expect(response.json()).toEqual({ blocked: false });
    await t.call(abortAssistantOp, { id });
  };
  expect((await send()).status).toBe(200);
  await oldSnapshot(0);
  expect((await send()).status).toBe(200);
  expect(t.fake.prompts.at(-1)?.system).toContain('_REQUIRED_END');
  await oldSnapshot(110000);
  expect((await send()).status).toBe(200);
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.system).toContain('Required: current (v1)');
  expect(t.fake.prompts.at(-1)?.system).not.toContain('_REQUIRED_END');
});
