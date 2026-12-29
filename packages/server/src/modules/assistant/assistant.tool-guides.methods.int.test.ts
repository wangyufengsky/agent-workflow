import { ASSISTANT_SKILLS, SkillName } from '@aw/builtin';
import { assistantToolName, ErrorCode, listProjectsOp, McpToolName, AssistantToolName as Tool } from '@aw/shared';
import { beforeAll, expect, it } from 'vitest';
import { readAssistantGuideRegistry } from '../../../test/helpers/assistant-guide-registry.ts';
import { createToolGuides, type ToolGuideScope } from './assistant.tool-guides.ts';

let registry: Awaited<ReturnType<typeof readAssistantGuideRegistry>>;
let guides: ReturnType<typeof createToolGuides>;
let mixed: ToolGuideScope;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const direct = new Set<string>([
  Tool.SessionSpawn,
  Tool.SessionList,
  Tool.SessionRead,
  Tool.SessionSend,
  Tool.SuggestDevelopment,
  assistantToolName(listProjectsOp.id),
  Tool.ReadAttachment,
  Tool.RunExcelScript,
  Tool.ScreenshotBrowser,
  McpToolName.Recall,
  McpToolName.UserSkill,
]);

beforeAll(async () => {
  registry = await readAssistantGuideRegistry();
  guides = createToolGuides(registry.tools, registry.skills);
  mixed = { visible: new Set(registry.tools.map((tool) => tool.name)), direct, maxBytes: 50 * 1024 };
});

it.each([
  ['把选中的文档版本转成 PPT', 'decks'],
  ['替我把项目复盘写成技能', 'navigation'],
  ['改第二页的双栏，保留演讲备注', 'deck-revision'],
  ['帮我排查哪个功能测试步骤失败', 'functional-tests'],
  ['给成员做份分析报告', 'team-analysis'],
  ['核实附件里这一段的出处', 'attachments'],
  ['把数据导出成 Excel 再对账', 'excel-script'],
  ['create a reusable skill', 'navigation'],
  ['SSH 比较多台服务器的配置', 'ssh'],
])('按实际业务找到方法 %s', (query, group) => {
  expect(guides.search(query, mixed).items[0]?.name).toBe(group);
});

it('发起指定 IDEA 组合的 HTTP 验收时能从模块和结果找到建单，缺少建单授权时不提示入口', () => {
  expect(guides.search('run functional test case start execution target service', mixed).items[0]?.name).toBe(
    'task-create',
  );
  const visible = new Set(mixed.visible);
  visible.delete('tasks_create');
  for (const query of ['java-modules', 'module-trial', 'functional-tests']) {
    expect(guides.describe(query, mixed).guide, query).toMatch(/task-create.*tasks_create/);
    expect(guides.describe(query, { ...mixed, visible }).guide, query).not.toMatch(/task-create|tasks_create/);
  }
});

it('模块取证只引导有权限的会话按清单的 Git 版本读取文件', () => {
  const visible = new Set(mixed.visible);
  visible.delete('git_file');
  for (const query of ['java-modules', 'projects_modules', SkillName.TaskRequirement]) {
    const result = guides.describe(query, mixed);
    expect(result.guide, query).toMatch(/git_file.*ref.*baseline.*path.*evidence/);
    expect(
      result.tools.map((tool) => tool.name),
      query,
    ).not.toContain('git_file');
    expect(guides.describe(query, { ...mixed, visible }).guide, query).not.toContain('git_file');
  }
});

it('核对固定版本的文件和目录时，分组与单项说明都标明按基准提交取证', () => {
  for (const query of ['git-files', 'git_tree', 'git_file']) {
    expect(guides.describe(query, mixed).guide, query).toMatch(/ref.*revision.*baseline.*commit SHA/i);
  }
});

it('所有主会话内置方法使用当前注册定义，组外直连也有唯一入口', () => {
  for (const name of ASSISTANT_SKILLS) {
    const result = guides.describe(name, mixed);
    const keys = result.tools.map((tool) => tool.name);
    expect(new Set(keys).size, name).toBe(keys.length);
    expect(result.guide, name).not.toMatch(/agent-workflow[-_]|\bload `aw-|the skill `aw-|\bsubmit_result\b/);
    for (const ref of result.direct ?? []) {
      expect(mixed.visible.has(ref) && direct.has(ref)).toBe(true);
      expect(keys).not.toContain(ref);
    }
    for (const key of direct)
      if (new RegExp(`\\b${key}\\b`, 'u').test(result.guide)) expect(result.direct, name).toContain(key);
    for (const tool of result.tools)
      expect(tool.inputSchema).toEqual(registry.tools.find((value) => value.name === tool.name)?.inputSchema);
  }
  const office = guides.describe(SkillName.OfficeDocs, mixed);
  expect(office.direct).toEqual(
    expect.arrayContaining([Tool.ReadAttachment, Tool.RunExcelScript, McpToolName.UserSkill]),
  );
  expect(office.guide).toMatch(/checks\.counts/);
  expect(office.guide).toContain('verified receipt');
  expect(office.guide).toContain('user_skill');
  expect(office.guide).toMatch(/action `load`/);
  expect(office.guide).toMatch(/plan_id/);
  expect(guides.describe(SkillName.TaskRequirement, mixed).tools.map((t) => t.name)).toContain('projects_modules');
  const delivery = guides.describe(SkillName.TaskDelivery, mixed);
  expect(delivery.tools.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      'tasks_get',
      'requirements_get',
      'functionalTests_read',
      'functionalTests_report',
      'functionalTest_rerun',
    ]),
  );
  expect(delivery.guide).toContain('linked rerun');
  const officeOnly = guides.describe('excel-script', mixed);
  expect(officeOnly.direct).toEqual(expect.arrayContaining([Tool.RunExcelScript, McpToolName.UserSkill]));
  expect(officeOnly.tools).toEqual([]);
});

it('去掉写权限后仍可读已有证据，不残留写操作、专员协议或不可见的直连引用', () => {
  const visible = new Set(['tasks_get', 'requirements_get', 'functionalTests_read', 'browser_read', 'read_attachment']);
  const scope = { ...mixed, visible, direct: new Set([...direct, 'functionalTest_rerun', 'assistant_actBrowser']) };
  const delivery = guides.describe(SkillName.TaskDelivery, scope);
  expect(delivery.tools.map((t) => t.name).sort()).toEqual(['functionalTests_read', 'requirements_get', 'tasks_get']);
  expect(delivery.guide).toContain('failing assertion');
  expect(delivery.guide).not.toMatch(
    /functionalTest_(repair|rerun)|tasks_(deliver|finishFrontend|reverifyRequirements)|functionalTests_report|settings_get/,
  );
  const diagnosis = guides.describe(SkillName.TaskDiagnosis, scope);
  expect(diagnosis.guide).toContain('tasks_get');
  expect(diagnosis.guide).not.toMatch(/tasks_(retry|timeline|list)|nodes_get|open_page/);
  const browser = guides.describe(SkillName.AssistantPreview, scope);
  expect(browser.guide).toContain('browser_read');
  expect(browser.guide).toContain('logs.console');
  expect(browser.guide).toMatch(/do not.*fetch/i);
  expect(JSON.stringify(browser)).not.toMatch(/assistant_actBrowser|browser_screenshot|previews_start|browser_open/);
  const sheet = guides.describe(SkillName.OfficeDocs, scope);
  expect(sheet.direct).toEqual([Tool.ReadAttachment]);
  expect(sheet.guide).not.toMatch(/user_skill|run_excel_script|process_document/);
});

it('部分可见时的分组索引与完整 Skill 摘要只列出已授权操作', () => {
  const scope = { ...mixed, visible: new Set(['projects_list', 'gitReviews_get']) };
  expect(guides.search('projects', scope).items[0]?.description).toBe('projects_list');
  expect(guides.search(SkillName.DesignGitReview, scope).items[0]?.description).toBe('gitReviews_get');
  expect(JSON.stringify(guides.search('', scope))).not.toMatch(/add a local Git repository|gitReviews_start/);
});

it('内置指南随试点开关切换，专业通道和用户包保持隔离', () => {
  const reviewNames = ['gitReviews_list', 'gitReviews_get', 'gitReviews_start', 'gitReviews_stop'];
  const pilot = {
    ...mixed,
    direct: new Set([...mixed.visible].filter((name) => !reviewNames.includes(name))),
    skills: new Set(['git-review']),
  };
  expect(guides.describe(SkillName.DesignGitReview, pilot).tools.map((t) => t.name)).toEqual(reviewNames);
  expect(guides.describe(SkillName.DesignGitReview, pilot).guide).not.toMatch(/designs_|decks_create|design-impact/);
  for (const name of ASSISTANT_SKILLS.filter((name) => name !== SkillName.DesignGitReview))
    expect(guides.search(name, pilot).items).toEqual([]);
  const directDeck = guides.describe('deck-revision', pilot);
  expect(directDeck.tools).toEqual([]);
  expect(directDeck.direct).toContain('decks_updateSlide');
  expect(guides.describe('user_skill', pilot).direct).toEqual(['user_skill']);
  expect(guides.describe('decks_updateSlide', mixed).tools).toHaveLength(1);
  expect(guides.search('aw-functional-testing', mixed).items).toEqual([]);
  expect(guides.search('aw-code-review', mixed).items).toEqual([]);
});

it('业务方法聚焦版本、双栏、验证与待授权结果', () => {
  const check = (query: string) => guides.describe(query, mixed).guide;
  expect(check('workbench_saveNote')).toMatch(/explicit.*note.*conversation/i);
  expect(check('decks_create')).toMatch(/artifact\.versions[\s\S]*artifactVersionId/);
  for (const name of ['decks_get', 'decks_updateSlide']) expect(check(name)).toMatch(/earlier.*deck.*slide.*switch/i);
  expect(check('decks_updateSlide')).toMatch(/two_column.*left.*right.*heading.*bullets.*notes/);
  expect(check('tasks_create')).toMatch(/start=false.*own baseline/);
  expect(check('tasks_create')).toMatch(/attachmentIds.*functionalTest\.caseAttachmentIds.*writes=\[\]/);
  expect(check('projects_get')).toContain('检查运行环境');
  expect(check('knowledge_get')).toContain('据此开始任务');
  expect(check(SkillName.AssistantCharts)).not.toMatch(/three (or more )?figures/);
  expect(check('task-create')).toMatch(/compoundSelection.*targetServiceId/);
  expect(check('task-create')).toContain('name workflows_list and args {}');
  expect(check('task-create')).toMatch(/tasks_create.*selected workflow ID.*planner inspects/);
  expect(check('open_form')).toContain('skills.create');
  expect(check('open_form')).toContain('values.source');
  expect(check('open_form')).toContain('browserTest.writes');
  expect(check('knowledge_followUp')).toMatch(/original sources.*researching/);
  expect(check('team_summary')).toContain('Never score or rank');
  expect(check('team_analyses_create')).toContain('sent to the model');
  expect(check('investigate_database')).toContain('investigation_id');
  expect(check('session_spawn')).toContain('without pending files');
});

it('16 KiB 可完整查询各用途组，整份指南超限时仍保留可容纳的核验说明和单项入口', () => {
  const scope = { ...mixed, direct: new Set<string>(), maxBytes: 16 * 1024 };
  const full = { ...scope, maxBytes: 50 * 1024 };
  for (const { name } of guides.search('', full).items) {
    const view = guides.describe(name, scope);
    expect(view.narrow, name).toBeUndefined();
    expect(size(view), name).toBeLessThanOrEqual(scope.maxBytes);
  }
  const docs = guides.describe(SkillName.OfficeDocs, { ...mixed, maxBytes: scope.maxBytes });
  expect(docs.narrow).toBe(true);
  expect(docs.guide).toContain('verified receipt');
  expect(docs.guide).toContain('describe');
  expect(docs.direct).toContain(Tool.RunExcelScript);
  expect(docs.tools).toEqual([]);
});

it('8 KiB 包含所有单项原始参数，过大的内置方法按用途缩小，禁止截断 JSON', () => {
  const maxBytes = 8 * 1024;
  const scope = { ...mixed, direct: new Set<string>(), maxBytes };
  for (const { name, inputSchema } of registry.tools) {
    const item = guides.describe(name, scope);
    expect(item.tools).toHaveLength(1);
    expect(item.tools[0]?.inputSchema, name).toEqual(inputSchema);
    expect(size(item), name).toBeLessThanOrEqual(maxBytes);
  }
  for (const name of ASSISTANT_SKILLS) {
    for (const limit of [maxBytes, maxBytes * 2]) {
      const result = guides.describe(name, { ...mixed, maxBytes: limit });
      expect(size(result), name).toBeLessThanOrEqual(limit);
      if (result.narrow) {
        expect(result.tools).toEqual([]);
        expect(result.guide).toContain('describe');
      }
    }
  }
  const inflated = createToolGuides(
    registry.tools.map((t) =>
      t.name === Tool.RunExcelScript
        ? { ...t, inputSchema: { ...t.inputSchema, description: '参数'.repeat(10000) } }
        : t,
    ),
    registry.skills,
  );
  expect(() => inflated.describe(Tool.RunExcelScript, { ...scope, maxBytes: 1024 * 1024 })).toThrow(
    expect.objectContaining({ code: ErrorCode.AttemptContextBudget }),
  );
});

it('工作区说明只在实际契约允许选择目录时出现', () => {
  const schemaFor = (name: string, property: string, selector: object) => {
    const tools = registry.tools.map((t) =>
      t.name !== name
        ? t
        : {
            ...t,
            inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, [property]: selector } },
          },
    );
    return createToolGuides(tools, registry.skills).describe(name, mixed).guide;
  };
  expect(schemaFor('knowledge_ask', 'workspaceId', { type: 'string' })).toContain('original workspace');
  expect(
    schemaFor('git_status', 'checkout', { oneOf: [{ properties: { workspaceId: { type: 'string' } } }] }),
  ).toContain('registered workspace ID');
  expect(schemaFor('git_status', 'checkout', { type: 'string' })).not.toContain('registered workspace ID');
  expect(guides.describe('knowledge_followUp', mixed).guide).not.toContain('workspaceId');
});

it('查询任务状态时可找到交付判断方法，受限角色不展示越权入口', () => {
  for (const query of ['task-status', 'tasks_list', 'tasks_get']) {
    const guided = guides.describe(query, mixed);
    expect(guided.guide).toContain(SkillName.TaskDelivery);
    expect(guided.tools.some((t) => t.name === 'tasks_deliver')).toBe(false);
    const restricted = guides.describe(query, { ...mixed, visible: new Set(['tasks_list', 'tasks_get']) });
    expect(restricted.guide).not.toContain(SkillName.TaskDelivery);
  }
});
