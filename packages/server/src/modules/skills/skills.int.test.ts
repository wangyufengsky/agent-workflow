import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantForm,
  AssistantPage,
  AssistantToolName,
  createConversationOp,
  createRoleOp,
  createSkillOp,
  createWorkflowOp,
  deleteRoleOp,
  deleteSkillOp,
  deleteWorkflowOp,
  ErrorCode,
  getSkillCatalogOp,
  getSkillVersionOp,
  getTaskOp,
  listProjectSkillBindingsOp,
  listRolesOp,
  listSkillsOp,
  McpToolName,
  ServerEventType,
  SKILL_SELECTION_MAX,
  sendAssistantMessageOp,
  setProjectSkillBindingOp,
  setSkillScopeOp,
  skillSnapshotsSchema,
  startTaskOp,
  TaskStatus,
  TranscriptEntryKind,
  TranscriptSystemEvent,
  updateSkillOp,
  updateWorkflowOp,
  WorkflowDeliverable,
  WorkflowPlanning,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

const skillMarkdown = (name: string, procedure: string) =>
  `---\nname: ${name}\ndescription: >-\n  用于编写运营复盘。\n  仅在确认数据之后使用。\nmetadata:\n  team: sales\n---\n\n${procedure}`;

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp();
});
afterEach(async () => {
  await app.close();
});

describe('我的 Skill', () => {
  it('保存 YAML 与正文，拒绝无效、重名及已不存在的 Skill', async () => {
    const source = skillMarkdown('monthly-review', '在开头注明统计周期。');
    const created = await app.call(createSkillOp, { source });
    expect(created.status).toBe(201);
    const { id } = created.body;
    expect((await app.call(listSkillsOp, {})).body.items).toEqual([
      {
        id,
        name: 'monthly-review',
        description: '用于编写运营复盘。 仅在确认数据之后使用。',
        version: 1,
        source,
        assistantEnabled: true,
      },
    ]);
    expect((await app.call(createSkillOp, { source })).body).toMatchObject({
      error: { code: ErrorCode.SkillNameTaken },
    });
    expect(
      (await app.call(createSkillOp, { source: source.replace('monthly-review', 'aw-monthly') })).body,
    ).toMatchObject({ error: { code: ErrorCode.SkillInvalid } });
    expect((await app.call(updateSkillOp, { id: randomUUID(), source })).body).toMatchObject({
      error: { code: ErrorCode.SkillNotFound },
    });
    expect((await app.call(deleteSkillOp, { id: randomUUID() })).body).toMatchObject({
      error: { code: ErrorCode.SkillNotFound },
    });
  });

  it('绑定按项目和流程生效，任务启动和重读时使用冻结的 Skill 版本', async () => {
    const { project } = await addProject(app);
    const one = (await app.call(createSkillOp, { source: skillMarkdown('report-style', '版本一：先写结论。') })).body;
    const binding = { projectId: project.id, workflowKey: ARTIFACT_WORKFLOW_KEY, skillIds: [one.id] };
    expect((await app.call(setProjectSkillBindingOp, { ...binding, skillIds: [randomUUID()] })).body).toMatchObject({
      error: { code: ErrorCode.SkillNotFound },
    });
    expect((await app.call(setProjectSkillBindingOp, { ...binding, workflowKey: 'missing' })).body).toMatchObject({
      error: { code: ErrorCode.WorkflowNotFound },
    });
    expect((await app.call(setProjectSkillBindingOp, binding)).body).toEqual(binding);
    expect((await app.call(listProjectSkillBindingsOp, { projectId: project.id })).body.items).toEqual([binding]);
    const other = await createTask(app, { projectId: project.id, workflow: 'feature', start: false });
    expect(other.skills).toBeUndefined();
    const task = await createTask(app, { projectId: project.id, workflow: ARTIFACT_WORKFLOW_KEY, start: false });
    expect(task.skills).toEqual([{ id: one.id, name: 'report-style', version: 1 }]);

    const { body: two } = await app.call(updateSkillOp, {
      id: one.id,
      source: skillMarkdown('report-style', '版本二：先写范围。'),
    });
    expect(two.version).toBe(2);
    const next = await createTask(app, { projectId: project.id, workflow: ARTIFACT_WORKFLOW_KEY, start: false });
    expect(next.skills).toEqual([{ id: one.id, name: 'report-style', version: 2 }]);
    expect((await app.call(deleteSkillOp, { id: one.id })).status).toBe(204);
    expect((await app.call(listProjectSkillBindingsOp, { projectId: project.id })).body.items).toEqual([]);

    app.fake.enqueue(
      script()
        .callTool(McpToolName.UserSkill, { action: 'list' })
        .callTool('write_task_text', { file: 'report.md', text: '# 结论' })
        .callTool('submit_result', { summary: '已生成报告' }),
      { title: '生成首版产物' },
    );
    const review = taskReaches(app, TaskStatus.Review);
    await app.call(startTaskOp, { id: task.id });
    await review;
    const prompt = app.fake.prompts.at(-1)?.system;
    expect(prompt).toContain('Optional: report-style');
    expect(app.fake.toolCalls.find((c) => c.name === McpToolName.UserSkill)?.result).toMatchObject({
      skills: [{ name: one.name, version: 1, description: one.description }],
    });
    expect(prompt).not.toContain('版本一：先写结论。');
    const { attempts } = app.app.services;
    const entries = attempts.listByTask(task.id).flatMap(({ id }) => attempts.transcript(id, 0).entries);
    expect(entries.some((e) => 'event' in e.data && e.data.event === TranscriptSystemEvent.SkillLoaded)).toBe(false);
    expect(prompt).not.toContain('版本二：先写范围。');
    const reread = (await app.call(getTaskOp, { id: task.id })).body.skills;
    expect(reread).toEqual(task.skills);
    const used = reread?.[0];
    if (!used) throw new Error('Missing task skill reference');
    expect((await app.call(getSkillVersionOp, { id: used.id, version: used.version })).body).toMatchObject({
      source: one.source,
    });
  });

  it('自定义流程发布新版本时保留绑定，删除后清除绑定', async () => {
    const { project } = await addProject(app);
    const { body: skill } = await app.call(createSkillOp, { source: skillMarkdown('draft-review', '对照统计周期。') });
    const input = { key: 'draft_report', name: '草稿复盘', copyFrom: await workflowId(app, 'feature') };
    const { body: workflow } = await app.call(createWorkflowOp, input);
    const binding = { projectId: project.id, workflowKey: input.key, skillIds: [skill.id] };
    await app.call(setProjectSkillBindingOp, binding);
    const { body: revised } = await app.call(updateWorkflowOp, { id: workflow.id, name: '复盘流程' });
    const task = await createTask(app, { projectId: project.id, workflow: input.key, start: false });
    expect(task.workflow.id).toBe(revised.id);
    expect(task.skills).toEqual([{ id: skill.id, name: skill.name, version: 1 }]);

    expect((await app.call(deleteWorkflowOp, { key: input.key })).status).toBe(204);
    expect((await app.call(listProjectSkillBindingsOp, { projectId: project.id })).body.items).toEqual([]);
    expect((await app.call(createWorkflowOp, input)).status).toBe(201);
    const next = await createTask(app, { projectId: project.id, workflow: input.key, start: false });
    expect(next.skills).toBeUndefined();
  });

  it('目录返回内置正文和运行时使用对象', async () => {
    const response = await app.call(getSkillCatalogOp, {});
    expect(response.status).toBe(200);
    const { builtin, scopes } = response.body;
    expect(builtin.map(({ name }) => name).sort()).toEqual([
      'aw-artifact-revision',
      'aw-assistant-charts',
      'aw-assistant-memory',
      'aw-assistant-preview',
      'aw-backend-development',
      'aw-code-review',
      'aw-db-readonly',
      'aw-design-analysis',
      'aw-design-git-review',
      'aw-frontend-development',
      'aw-functional-testing',
      'aw-image-analysis',
      'aw-merge-conflicts',
      'aw-office-docs',
      'aw-offline-network',
      'aw-page-check',
      'aw-recurring-work',
      'aw-remote-operations',
      'aw-submit-result',
      'aw-task-delivery',
      'aw-task-diagnosis',
      'aw-task-requirement',
      'aw-workbench',
    ]);
    expect(builtin.find(({ name }) => name === 'aw-design-git-review')).toMatchObject({
      source: expect.stringContaining('name: aw-design-git-review'),
      assistantEnabled: true,
      agents: [],
      workflows: [],
    });
    expect(builtin.find(({ name }) => name === 'aw-design-analysis')).toMatchObject({
      source: expect.stringContaining('name: aw-design-analysis'),
      assistantEnabled: false,
      agents: ['designer'],
      workflows: [],
    });
    expect(builtin.find(({ name }) => name === 'aw-functional-testing')).toMatchObject({
      source: expect.stringContaining('test_case_revise'),
      assistantEnabled: false,
      agents: [],
      workflows: ['functional_test'],
    });
    expect(builtin.find(({ name }) => name === 'aw-submit-result')).toMatchObject({
      source: expect.stringContaining('agent-workflow_get_submission_guide'),
      assistantEnabled: false,
      agents: ['planner', 'executor', 'reviewer', 'database_analyst'],
    });
    expect(builtin.find(({ name }) => name === 'aw-image-analysis')).toMatchObject({
      source: expect.stringContaining('agent-workflow_analyze_image'),
      assistantEnabled: true,
      agents: ['planner', 'executor', 'reviewer', 'code_reviewer'],
    });
    expect(builtin.find(({ name }) => name === 'aw-page-check')).toMatchObject({
      source: expect.stringContaining('name: aw-page-check'),
      assistantEnabled: false,
      agents: ['planner', 'executor', 'reviewer'],
    });
    expect(builtin.find(({ name }) => name === 'aw-db-readonly')).toMatchObject({
      assistantEnabled: true,
      agents: ['planner', 'executor', 'reviewer', 'database_analyst', 'researcher'],
    });
    expect(builtin.find(({ name }) => name === 'aw-code-review')).toMatchObject({
      source: expect.stringContaining('name: aw-code-review'),
      assistantEnabled: false,
      agents: ['reviewer', 'code_reviewer'],
    });
    expect(builtin).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'aw-assistant-memory',
          source: expect.stringContaining('name: aw-assistant-memory'),
          assistantEnabled: true,
          agents: [],
        }),
        expect.objectContaining({ name: 'aw-task-delivery', assistantEnabled: true, agents: [] }),
        ...['aw-artifact-revision', 'aw-backend-development', 'aw-frontend-development'].map((name) =>
          expect.objectContaining({ name, assistantEnabled: false, agents: ['executor'] }),
        ),
      ]),
    );
    expect(scopes).toEqual([]);
  });

  it('同一角色可按所有项目或指定项目授权，重叠授权和旧流程绑定只加载一份', async () => {
    const { project } = await addProject(app);
    const other = (await addProject(app)).project;
    const { body: skill } = await app.call(createSkillOp, { source: skillMarkdown('all-projects', '核对口径。') });
    const { body: role } = await app.call(createRoleOp, {
      key: 'reporter',
      name: '报表',
      baseAgent: 'executor',
      prompt: 'Report.',
    });
    const {
      body: { items },
    } = await app.call(listRolesOp, {});
    const developer = items.find((r) => r.key === 'developer');
    if (!developer) throw new Error('Missing developer');
    const global = { projectId: null, roleIds: [developer.id] };
    const local = { projectId: project.id, roleIds: [role.id] };
    const legacy = { projectId: project.id, workflowKey: 'feature', roleIds: [developer.id] };
    const scope = { id: skill.id, assistantEnabled: false, bindings: [global, local, legacy] };
    expect((await app.call(setSkillScopeOp, scope)).status).toBe(200);
    await app.close();
    app = await createTestApp({ dataDir: app.dataDir });
    const read = async () => (await app.call(getSkillCatalogOp, {})).body.scopes[0]?.bindings;
    expect(await read()).toEqual(expect.arrayContaining(scope.bindings));
    const bound = async (projectId: string, workflow: string) => {
      const task = await createTask(app, { projectId, workflow, start: false });
      const db = new DatabaseSync(join(app.dataDir, DATABASE_FILE), { readOnly: true });
      try {
        const snapshot = db.prepare('SELECT skills FROM tasks WHERE id=?').get(task.id)?.skills;
        if (typeof snapshot !== 'string') throw new Error('Missing snapshot');
        return skillSnapshotsSchema.parse(JSON.parse(snapshot));
      } finally {
        db.close();
      }
    };
    for (const key of ['feature', 'bugfix']) {
      const both = await bound(project.id, key);
      expect(both).toHaveLength(1);
      expect(new Set(both[0]?.roleIds)).toEqual(new Set([role.id, developer.id]));
      expect((await bound(other.id, key)).map((s) => s.roleIds)).toEqual([[developer.id]]);
    }
    expect((await app.call(setSkillScopeOp, { ...scope, bindings: [local, local] })).status).toBe(400);
    expect(
      (await app.call(setSkillScopeOp, { ...scope, bindings: [{ ...global, roleIds: [randomUUID()] }] })).body,
    ).toMatchObject({ error: { code: ErrorCode.RoleNotFound } });
    expect(await read()).toEqual(expect.arrayContaining(scope.bindings));
    expect((await app.call(deleteRoleOp, { id: role.id })).status).toBe(204);
    expect(await read()).toHaveLength(2);
    expect((await app.call(setSkillScopeOp, { ...scope, bindings: [legacy] })).status).toBe(200);
    expect(await bound(other.id, 'feature')).toEqual([]);
    expect(await bound(project.id, 'bugfix')).toEqual([]);
    expect((await bound(project.id, 'feature')).map((s) => s.roleIds)).toEqual([[developer.id]]);
  });

  it('按同一角色实际命中的不同 Skill 计算上限，超限时保留原授权', async () => {
    const { project } = await addProject(app);
    const {
      body: { items },
    } = await app.call(listRolesOp, {});
    const developer = items.find((r) => r.key === 'developer');
    const tester = items.find((r) => r.key === 'tester');
    if (!developer || !tester) throw new Error('Missing roles');
    const grant = (id: string, roleId: string, projectId: string | null) =>
      app.call(setSkillScopeOp, {
        id,
        assistantEnabled: false,
        bindings: [{ projectId, roleIds: [roleId] }],
      });
    for (let i = 0; i < SKILL_SELECTION_MAX; i++) {
      const { body: skill } = await app.call(createSkillOp, { source: skillMarkdown('style-' + i, '核对口径。') });
      expect((await grant(skill.id, developer.id, i === 0 ? project.id : null)).status).toBe(200);
    }
    const { body: extra } = await app.call(createSkillOp, { source: skillMarkdown('checks', '检查。') });
    const saved = await grant(extra.id, tester.id, null);
    expect(saved.status).toBe(200);
    expect((await grant(extra.id, developer.id, null)).body).toMatchObject({
      error: { code: ErrorCode.SkillBindingLimit },
    });
    expect((await app.call(getSkillCatalogOp, {})).body.scopes).toContainEqual(saved.body);
    const legacy = { projectId: project.id, workflowKey: 'feature', skillIds: [extra.id] };
    expect((await app.call(setProjectSkillBindingOp, legacy)).body).toMatchObject({
      error: { code: ErrorCode.SkillBindingLimit },
    });
    expect((await app.call(listProjectSkillBindingsOp, { projectId: project.id })).body.items).toEqual([]);
  });

  it('角色按需读取创建时授权的 Skill，同为执行角色的其他角色不可见', async () => {
    const { project } = await addProject(app);
    const { body: listed } = await app.call(listRolesOp, {});
    const developer = listed.items.find(({ key }) => key === 'developer');
    const tester = listed.items.find(({ key }) => key === 'tester');
    if (developer === undefined || tester === undefined) throw new Error('Missing roles');

    const workflow = await app.call(createWorkflowOp, {
      key: 'role_skill_test',
      name: '限定角色的流程',
      planning: WorkflowPlanning.Fixed,
      deliverable: WorkflowDeliverable.Report,
      definition: {
        allowedRoles: [developer.key, tester.key],
        template: {
          nodes: [
            { key: 'implement', title: '实现步骤', roleKey: developer.key, instructions: '按计划处理', dependsOn: [] },
            { key: 'test', title: '测试步骤', roleKey: tester.key, instructions: '进行复核', dependsOn: ['implement'] },
          ],
        },
        checkpoints: { confirm_plan: false, accept_each_node: false },
        defaultAcceptance: { checks: [], manual: false },
      },
    });
    expect(workflow.status).toBe(201);
    const { body: skill } = await app.call(createSkillOp, {
      source: skillMarkdown('role-procedure', '仅指定角色执行口径确认。'),
    });
    const scope = {
      id: skill.id,
      assistantEnabled: false,
      bindings: [{ projectId: project.id, roleIds: [developer.id] }],
    };
    expect((await app.call(setSkillScopeOp, scope)).body).toEqual(scope);
    expect((await app.call(getSkillCatalogOp, {})).body.scopes).toEqual([scope]);
    const other = (await addProject(app)).project;
    expect(
      (await createTask(app, { projectId: other.id, workflow: workflow.body.key, start: false })).skills,
    ).toBeUndefined();
    expect((await createTask(app, { projectId: project.id, workflow: 'feature', start: false })).skills).toEqual([
      { id: skill.id, name: skill.name, version: 1 },
    ]);

    const task = await createTask(app, { projectId: project.id, workflow: workflow.body.key, start: false });
    const otherRole = {
      ...scope,
      bindings: [{ projectId: null, roleIds: [tester.id] }],
    };
    expect((await app.call(setSkillScopeOp, otherRole)).body).toEqual(otherRole);
    const review = taskReaches(app, TaskStatus.Review);
    const load = { action: 'load', name: skill.name };
    app.fake.enqueue(
      script()
        .callTool(McpToolName.UserSkill, load)
        .callTool(McpToolName.UserSkill, load)
        .callTool('submit_result', { summary: '已实现' }),
      { title: '实现步骤' },
    );
    app.fake.enqueue(script().callTool(McpToolName.UserSkill, load).callTool('submit_result', { summary: '已复核' }), {
      title: '测试步骤',
    });
    expect((await app.call(startTaskOp, { id: task.id })).status).toBe(200);
    await review;
    const getPrompt = (title: string) => {
      const session = app.fake.sessions.find((item) => item.title.endsWith(title));
      return app.fake.prompts.find((item) => item.sessionId === session?.id)?.system;
    };
    expect(getPrompt('实现步骤')).toContain('Optional: role-procedure — 用于编写运营复盘。');
    expect(getPrompt('实现步骤')).not.toContain('仅指定角色执行口径确认。');
    expect(getPrompt('测试步骤')).toBeDefined();
    expect(getPrompt('测试步骤')).not.toContain(skill.name);
    expect(app.fake.toolCalls.filter((c) => c.name === McpToolName.UserSkill).map((c) => c.result)).toMatchObject([
      { content: '仅指定角色执行口径确认。' },
      { content: '仅指定角色执行口径确认。' },
      { code: ErrorCode.McpToolNotAllowed },
    ]);
    const { attempts } = app.app.services;
    const entries = attempts.listByTask(task.id).flatMap(({ id }) => attempts.transcript(id, 0).entries);
    expect(entries.filter((e) => 'event' in e.data && e.data.event === TranscriptSystemEvent.SkillLoaded)).toHaveLength(
      1,
    );

    const { body: conversation } = await app.call(createConversationOp, {});
    expect(
      (
        await app.call(sendAssistantMessageOp, {
          id: conversation.id,
          context: { page: AssistantPage.Skills, params: {} },
          text: '使用这条 Skill',
          skillIds: [skill.id],
        })
      ).body,
    ).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
    expect(
      (
        await app.call(setSkillScopeOp, {
          ...scope,
          bindings: [{ projectId: project.id, workflowKey: workflow.body.key, roleIds: [randomUUID()] }],
        })
      ).body,
    ).toMatchObject({ error: { code: ErrorCode.RoleNotFound } });
    expect((await app.call(getSkillCatalogOp, {})).body.scopes).toEqual([otherRole]);
  });

  it('助手只为所选消息加载 Skill，提炼出的草稿留给用户保存', async () => {
    const { body: one } = await app.call(createSkillOp, { source: skillMarkdown('team-report', '用固定统计口径。') });
    const { body: conversation } = await app.call(createConversationOp, {});
    const message = { id: conversation.id, context: { page: AssistantPage.Home, params: {} } };
    const idle = () =>
      waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === conversation.id && !c.busy);
    const ready = idle();
    expect(
      (await app.call(sendAssistantMessageOp, { ...message, text: '整理本期复盘', skillIds: [one.id] })).status,
    ).toBe(200);
    await ready;
    expect(app.fake.prompts.at(-1)?.system).toContain('### team-report (v1)\n\n用固定统计口径。');
    const source = skillMarkdown('reusable-report', '先核对统计周期，再按渠道列出实绩。');
    app.fake.enqueue(
      script().callDeferredTool(AssistantToolName.OpenForm, { form: AssistantForm.CreateSkill, values: { source } }),
    );
    const opened = waitForEvent(app.app.events, ServerEventType.AssistantOpenForm);
    const ended = idle();
    await app.call(sendAssistantMessageOp, { ...message, text: '把刚才的操作提炼成 Skill' });
    expect(await opened).toEqual({
      conversationId: conversation.id,
      form: AssistantForm.CreateSkill,
      values: { source },
    });
    await ended;
    expect(app.fake.prompts.at(-1)?.system).not.toContain('### team-report (v1)');
    expect((await app.call(listSkillsOp, {})).body.items.map(({ name }) => name)).toEqual(['team-report']);
    expect(
      (await app.call(sendAssistantMessageOp, { ...message, text: '重试', skillIds: [randomUUID()] })).body,
    ).toMatchObject({ error: { code: ErrorCode.SkillNotFound } });
  });
});

it('从助手历史消息读取已删除包的原版文件，新消息不再允许选用', async () => {
  const source = skillMarkdown('stored-report', '第一版正文');
  const files = [{ path: 'references/plan.txt', data: Buffer.from('第一版说明').toString('base64') }];
  const {
    body: { id },
  } = await app.call(createSkillOp, { source, files });
  const { body: conversation } = await app.call(createConversationOp, {});
  const message = {
    id: conversation.id,
    context: { page: AssistantPage.Home, params: {} },
    text: '根据模板整理',
    skillIds: [id],
  };
  const ready = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === conversation.id && !c.busy,
  );
  expect((await app.call(sendAssistantMessageOp, message)).status).toBe(200);
  await ready;
  expect(
    (await app.call(updateSkillOp, { id, source: skillMarkdown('stored-report', '第二版正文'), files: [] })).body
      .version,
  ).toBe(2);
  await app.call(deleteSkillOp, { id });
  expect((await app.call(sendAssistantMessageOp, message)).body).toMatchObject({
    error: { code: ErrorCode.SkillNotFound },
  });
  const item = app.app.services.assistant
    .transcript(conversation.id, 0)
    .entries.find((entry) => entry.kind === TranscriptEntryKind.UserMessage);
  const used = item?.data.skills?.[0];
  expect(used).toEqual({ id, version: 1, name: 'stored-report' });
  if (!used) throw new Error('Missing assistant message skill reference');
  expect((await app.call(getSkillVersionOp, { id: used.id, version: used.version })).body).toMatchObject({
    source,
    files,
  });
});
