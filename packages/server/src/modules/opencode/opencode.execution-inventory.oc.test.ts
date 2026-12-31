import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  BROWSER_TEST_TOOLS,
  createDeckOp,
  createTaskOp,
  followUpKnowledgeOp,
  generateDeckOp,
  getAttemptContextOp,
  getRequirementsOp,
  listMcpToolsOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
  ServerEventType,
  SessionAgent,
  SlideLayout,
  startGitReviewOp,
  startTaskOp,
  updateSettingsOp,
} from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import type { TestApp } from '../../../test/helpers/app.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject, createTask, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';

const provider = compactionProvider();
let t: TestApp;
beforeAll(async () => {
  t = await createScriptedApp((await provider.start()).OPENCODE_CONFIG);
  expect(
    (await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory', 'scheduler.maxConcurrentAttempts': 1 }))
      .status,
  ).toBe(200);
});
afterEach(() => {
  provider.inventory.length = 0;
});
afterAll(async () => {
  await t.close();
  await provider.close();
});
const toolNames = (tools: unknown[]) =>
  tools.map((t) => z.object({ function: z.object({ name: z.string() }) }).parse(t).function.name);
const prefix = (name: McpToolName) => MCP_TOOL_PREFIX + name;
function submit(tool: McpToolName, args: Record<string, unknown>) {
  provider.inventory.push({ name: prefix(tool), args });
}
const menus = (start: number) =>
  provider.requests
    .slice(start)
    .filter((r) => r.model === 'inventory' && r.tools.length && r.messages.at(-1)?.role === 'user')
    .map((r) => r.tools);
async function run(kind: AttemptKind, start: () => Promise<{ status: number }>, expected: number) {
  const cursor = provider.requests.length;
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === kind && attempt.endedAt !== null,
    30000,
  );
  const [result, { attempt }] = await Promise.all([start(), ended]);
  expect(result.status).toBe(expected);
  expect(attempt.status).toBe(AttemptStatus.Succeeded);
  const sent = menus(cursor);
  expect(sent).toHaveLength(1);
  return { attempt, first: sent[0] ?? [] };
}

it('@opencode 研究专员可见定义与提供方的真实负担，原会话追问保持不变', async () => {
  const { project } = await addProject(t);
  submit(McpToolName.SubmitAnswer, { answer: '已核查', citations: [] });
  let id = '';
  const { attempt, first } = await run(
    AttemptKind.Research,
    async () => {
      const result = await t.call(askKnowledgeOp, {
        projectId: project.id,
        question: '核查项目',
        sources: { code: true, docs: true, database: false, web: false },
      });
      id = result.body.id;
      return result;
    },
    201,
  );
  const {
    body: { budget },
  } = await t.call(getAttemptContextOp, { id: attempt.id });
  const {
    body: { items },
  } = await t.call(listMcpToolsOp, {});
  const allowed = new Set(
    items.filter((t) => t.allowedKinds.includes(AttemptKind.Research)).map((t) => MCP_TOOL_PREFIX + t.name),
  );
  const tools = first;
  const names = toolNames(tools);
  const counted = tools.filter((_, i) => names[i]?.startsWith(MCP_TOOL_PREFIX));
  const valid = tools.filter((_, i) => allowed.has(names[i] ?? ''));
  const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
  console.info(
    'controlled research',
    JSON.stringify({
      budget: budget?.toolSizes,
      provider: {
        total: tools.length,
        exec: counted.length,
        bytes: bytes(counted),
        allowed: valid.length,
        allowedBytes: bytes(valid),
      },
    }),
  );
  const sizes = budget?.toolSizes;
  if (!sizes) throw new Error('No research tool budget');
  expect(valid.length).toBeGreaterThan(0);
  expect(counted.length).toBe(valid.length);
  expect(sizes.toolCount).toBe(valid.length);
  expect(sizes.toolBytes + sizes.wrapperBytes).toBe(bytes(valid));
  expect(sizes.restrictedToolCount ?? 0).toBe(counted.length - valid.length);
  expect(sizes.restrictedToolBytes ?? 0).toBe(bytes(counted) - bytes(valid));
  expect(toolCost(sizes, 4).knownBytes).toBe(bytes(tools));

  expect(names).toContain('read');
  expect(names).not.toContain('edit');
  expect(names).not.toContain('write');
  expect(names).toContain(prefix(McpToolName.SubmitAnswer));
  submit(McpToolName.SubmitAnswer, { answer: '原会话已核查', citations: [] });
  const follow = await run(
    AttemptKind.Research,
    () => t.call(followUpKnowledgeOp, { id, question: '再次核查项目' }),
    200,
  );
  const sessionId = t.app.services.attempts.get(attempt.id).opencodeSessionId;
  expect(sessionId).toBeTruthy();
  expect(t.app.services.attempts.get(follow.attempt.id).opencodeSessionId).toBe(sessionId);
  expect(toolNames(follow.first)).toEqual(names);
});

it('@opencode Git 审查读取项目并提交结构化结论，隐藏其他角色的提交和写入', async () => {
  const { project, repo } = await addProject(t, { files: { 'index.ts': 'export const value = 1;' } });
  await writeFile(join(repo.path, 'index.ts'), 'export const value = 2;');
  submit(McpToolName.SubmitFindings, { summary: '未发现问题', findings: [] });
  const { first } = await run(
    AttemptKind.GitReview,
    () => t.call(startGitReviewOp, { id: project.id, target: { kind: 'worktree' } }),
    201,
  );
  const names = toolNames(first);
  expect(names).toContain('read');
  expect(names).toContain(prefix(McpToolName.SubmitFindings));
  for (const denied of [
    'edit',
    'write',
    'apply_patch',
    prefix(McpToolName.SubmitAnswer),
    prefix(McpToolName.SubmitResult),
    prefix(McpToolName.SubmitReview),
  ])
    expect(names).not.toContain(denied);
});

it('@opencode 浏览器测试与清单核验分步提交，提供方只收到各阶段允许的真实工具', async () => {
  const { project } = await addProject(t);
  const { body: task } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, 'browser_test'),
    requirement: '复测订单筛选',
    browserTest: { target: 'http://127.0.0.1:5173/', writes: [] },
    start: false,
    requirements: [{ title: '订单筛选', expected: '只显示已支付订单' }],
  });
  const [filter] = (await t.call(getRequirementsOp, { id: task.id })).body.items;
  if (!filter) throw new Error('Missing requirement');
  submit(McpToolName.BrowserSubmitReport, { summary: '筛选正确' });
  submit(McpToolName.SubmitResult, {
    summary: '检查通过',
    requirement_results: [{ item_id: filter.id, conclusion: 'pass', note: '正常筛选' }],
  });
  const cursor = provider.requests.length;
  const review = taskReaches(t, 'review', 30000);
  await t.call(startTaskOp, { id: task.id });
  await review;
  expect((await t.call(getRequirementsOp, { id: task.id })).body.items[0]?.latest?.conclusion).toBe('pass');
  const requests = menus(cursor);
  expect(requests).toHaveLength(2);
  for (const [index, submission] of [McpToolName.BrowserSubmitReport, McpToolName.SubmitResult].entries()) {
    const names = toolNames(requests[index] ?? []);
    expect(names.filter((name) => name.startsWith(MCP_TOOL_PREFIX)).sort()).toEqual(
      [...BROWSER_TEST_TOOLS, submission].map(prefix).sort(),
    );
    for (const denied of ['read', 'edit', 'write', 'bash', 'apply_patch']) expect(names).not.toContain(denied);
  }
});

it('@opencode 文稿沿用原会话和原生权限，两种提交都计量，服务端按当前阶段校验', async () => {
  const title = '本周进展';
  submit(McpToolName.SubmitOutline, {
    title,
    understanding: { audience: '开发团队', duration: '约五分钟', assumptions: ['了解背景'] },
    slides: [{ layout: SlideLayout.Cover, title, points: ['交付情况'] }],
  });
  let id = '';
  const outline = await run(
    AttemptKind.DeckOutline,
    async () => {
      const result = await t.call(createDeckOp, {
        brief: title,
        materials: [{ kind: 'text', content: '本周已交付' }],
        slideCount: 1,
      });
      id = result.body.id;
      return result;
    },
    201,
  );
  const names = toolNames(outline.first);
  const source = t.app.services.attempts.get(outline.attempt.id);
  if (!source.opencodeSessionId) throw new Error('Missing outline session');
  const ref = { sessionId: source.opencodeSessionId, directory: source.directory };
  const rules = await t.app.services.opencode.sessionRules(ref);
  expect(rules).toContainEqual({ permission: 'bash', pattern: '*', action: 'ask' });
  expect(names).toContain(prefix(McpToolName.SubmitOutline));
  expect(names).toContain(prefix(McpToolName.SubmitSlide));
  submit(McpToolName.SubmitSlide, { page: 1, content: { layout: SlideLayout.Cover, title, subtitle: '本周已交付' } });
  const slides = await run(AttemptKind.DeckSlides, () => t.call(generateDeckOp, { id }), 200);
  const original = ref.sessionId;
  expect(t.app.services.attempts.get(slides.attempt.id).opencodeSessionId).toBe(original);
  const page = toolNames(slides.first);
  expect(page).toContain(prefix(McpToolName.SubmitOutline));
  expect(page).toContain(prefix(McpToolName.SubmitSlide));
  expect(await t.app.services.opencode.sessionRules(ref)).toEqual(rules);
  const {
    body: { budget },
  } = await t.call(getAttemptContextOp, { id: slides.attempt.id });
  expect(budget?.toolSizes?.restrictedToolCount).toBe(1);
  expect(budget?.toolSizes?.restrictedToolBytes).toBeGreaterThan(0);
});

it('@opencode 修复任务的执行节点保留编辑和结果提交，复审节点只读且交付评审', async () => {
  const { project } = await addProject(t, { checkCommand: null });
  submit(McpToolName.SubmitResult, { summary: '已定位' });
  submit(McpToolName.SubmitResult, { summary: '已修复' });
  submit(McpToolName.SubmitReview, { verdict: 'pass', summary: '通过' });
  const cursor = provider.requests.length;
  const review = taskReaches(t, 'review', 30000);
  await createTask(t, { projectId: project.id, workflow: 'bugfix' });
  await review;
  const sent = menus(cursor);
  expect(sent).toHaveLength(3);
  for (const menu of sent.slice(0, 2)) {
    const names = toolNames(menu);
    expect(names).toContain('edit');
    expect(names).toContain('write');
    expect(names).toContain(prefix(McpToolName.SubmitResult));
    expect(names).not.toContain(prefix(McpToolName.SubmitReview));
    expect(names).not.toContain(prefix(McpToolName.SubmitAnswer));
  }
  const reviewer = toolNames(sent[2] ?? []);
  expect(reviewer).toContain('read');
  expect(reviewer).toContain(prefix(McpToolName.SubmitReview));
  expect(reviewer).not.toContain(prefix(McpToolName.SubmitResult));
  expect(reviewer).not.toContain('edit');
  expect(reviewer).not.toContain('write');
});

it('@opencode 物理会话的权限更新保留旧规则，后续仅追加差异', async () => {
  const { project } = await addProject(t);
  const original = { permission: 'bash', pattern: '*', action: 'ask' } as const;
  const change = { permission: prefix(McpToolName.SubmitAnswer), pattern: '*', action: 'deny' } as const;
  const sessionId = await t.app.services.opencode.createSession({
    agent: OPENCODE_AGENT_NAME[SessionAgent.SlidesWriter],
    directory: project.repoPath,
    title: 'Permission probe',
    permission: [original],
  });
  const ref = { sessionId, directory: project.repoPath };
  await t.app.services.opencode.setPermissions({ ...ref, permission: [change] });
  expect(await t.app.services.opencode.sessionRules(ref)).toEqual([original, change]);
});
