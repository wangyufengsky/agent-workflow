import { ASSISTANT_SKILLS, SkillName } from '@aw/builtin';
import { AssistantToolName, type BuiltinSkillDTO, ErrorCode, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { beforeAll, expect, it } from 'vitest';
import { readAssistantGuideRegistry } from '../../../test/helpers/assistant-guide-registry.ts';
import { createToolGuides, isDeferred, TOOL_GUIDE_MAX_BYTES, type ToolGuideScope } from './assistant.tool-guides.ts';

let tools: Tool[];
let skills: BuiltinSkillDTO[];
let guides: ReturnType<typeof createToolGuides>;
let all: ToolGuideScope;
const REVIEW = ['gitReviews_list', 'gitReviews_get', 'gitReviews_start', 'gitReviews_stop'];

beforeAll(async () => {
  ({ tools, skills } = await readAssistantGuideRegistry());
  guides = createToolGuides(tools, skills);
  all = { visible: new Set(tools.map((tool) => tool.name)), direct: new Set(), maxBytes: 1024 * 1024 };
});

it('逐项对照应用 MCP 的真实清单和参数，完整覆盖且只出现一次', () => {
  const names = tools.map((tool) => tool.name).sort();
  expect(guides.coverage()).toEqual(names);
  const groups = guides.search('', all).items;
  expect(groups.flatMap(({ name }) => guides.describe(name, all).tools.map((tool) => tool.name)).sort()).toEqual(names);
  for (const { name, inputSchema } of tools) {
    expect(guides.search(name, all).items.map((item) => item.name)).toEqual([name]);
    const single = guides.describe(name, all);
    expect(single.tools).toHaveLength(1);
    expect(single.tools[0]).toMatchObject({ name, inputSchema });
    const direct = guides.describe(name, { ...all, direct: all.visible });
    expect(direct.tools).toEqual([]);
    expect(direct.direct).toEqual([name]);
    expect(direct.guide).toContain('runtime');
  }
});

it('完整清单在实际回复上限内能逐项获取。直连不复制参数，旧委派不被重新推荐', () => {
  const current = tools.filter((t) => t.name !== AssistantToolName.DelegateWork);
  const scope = {
    visible: new Set(current.map((t) => t.name)),
    direct: new Set(current.filter((t) => !isDeferred(t.name)).map((t) => t.name)),
    maxBytes: TOOL_GUIDE_MAX_BYTES,
  };
  const directory = guides.search('', scope);
  expect(Buffer.byteLength(JSON.stringify(directory))).toBeLessThanOrEqual(scope.maxBytes);
  expect(JSON.stringify(directory)).not.toContain(AssistantToolName.DelegateWork);
  for (const { name, inputSchema } of current) {
    const entry = guides.describe(name, scope);
    expect(Buffer.byteLength(JSON.stringify(entry)), name).toBeLessThanOrEqual(scope.maxBytes);
    if (scope.direct.has(name)) {
      expect(entry.direct, name).toContain(name);
      expect(entry.tools, name).toEqual([]);
    } else {
      expect(entry.tools, name).toHaveLength(1);
      expect(entry.tools[0]?.inputSchema, name).toEqual(inputSchema);
    }
  }
  for (const skill of ASSISTANT_SKILLS) {
    const entry = guides.describe(skill, scope);
    expect(entry.guide, skill).not.toContain(AssistantToolName.DelegateWork);
    expect(Buffer.byteLength(JSON.stringify(entry)), skill).toBeLessThanOrEqual(scope.maxBytes);
  }
});

it('角色、专员和用户包的指令不混入主会话的内置方法', () => {
  const excerpts = new Map([
    [SkillName.TaskRequirement, 'What goes in'],
    [SkillName.TaskDiagnosis, 'Find the actual cause'],
    [SkillName.RecurringWork, '**Frequency.**'],
    [SkillName.OfficeDocs, 'ctx.addSheet'],
    [SkillName.AssistantCharts, 'Shaping the data'],
    [SkillName.AssistantPreview, 'PREVIEW_NOT_CONFIGURED'],
    [SkillName.ImageAnalysis, 'Ask one focused question'],
    [SkillName.AssistantMemory, 'Save stable facts'],
    [SkillName.DbReadonly, 'SELECT COUNT(*)'],
    [SkillName.TaskDelivery, 'Task acceptance and delivery'],
    [SkillName.DesignGitReview, 'Look up potential impact'],
    [SkillName.Workbench, '先取证再归纳'],
    [SkillName.RemoteOperations, '同名文件不能混用'],
  ]);
  expect([...excerpts.keys()].sort()).toEqual([...ASSISTANT_SKILLS].sort());
  for (const [name, excerpt] of excerpts) {
    expect(guides.search(name, all).items[0]?.name).toBe(name);
    const { guide, tools } = guides.describe(name, all);
    expect(guide).toContain(excerpt);
    expect(guide).not.toMatch(
      /agent-workflow[-_]|^---|\bsubmit_result\b|Citing a query|the knowledge researcher|Fewer than three figures/,
    );
    expect(tools.length).toBeGreaterThan(0);
  }
  for (const { name } of skills.filter((skill) => !skill.assistantEnabled)) {
    expect(guides.search(name, all).items).toEqual([]);
    expect(() => guides.describe(name, all)).toThrow(expect.objectContaining({ code: ErrorCode.McpToolNotAllowed }));
  }
});

it('审查试点只取复合指南的审查部分，主工作区、隔离工作区和原有记录按当前定义区分', () => {
  const pilot = {
    ...all,
    direct: new Set([...all.visible].filter((name) => !REVIEW.includes(name))),
    skills: new Set(['git-review']),
  };
  const review = guides.describe('git-review', pilot);
  expect(review.tools.map((tool) => tool.name)).toEqual(REVIEW);
  expect(review.guide).toContain('previous review');
  // 备用查询只能在指定编号确实失败后进行。
  expect(guides.describe('gitReviews_get', pilot).guide).toMatch(/wait.*result.*fallback/i);
  expect(guides.describe('gitReviews_start', pilot).guide).toMatch(/several.*branch.*ask/i);
  expect(review.guide).toContain('project ID');
  expect(review.guide).toContain('reviewId');
  expect(review.guide).toContain('merge base');
  expect(review.guide).toContain('The reviewer gathers the diff');
  expect(review.guide).toMatch(/pending changes.*focus/i);
  expect(guides.describe('worktrees_list', all).guide).toMatch(/dirty.*branches.*ask.*shell/i);
  expect(guides.describe('gitReviews_get', pilot).guide).not.toContain('submit the target');
  expect(review.guide).not.toMatch(/designs_|decks_create|Look up potential impact/);
  expect(guides.describe(SkillName.DesignGitReview, pilot)).toEqual(review);
  expect(guides.describe('design-impact', pilot).guide).not.toContain('freshness');
  expect(guides.search(SkillName.TaskDelivery, pilot).items).toEqual([]);
  expect(guides.describe('gitReviews_get', pilot).guide).toMatch(/existing report by reviewId/);
  expect(guides.describe('gitReviews_get', pilot).guide).not.toMatch(/target|gitReviews_start|project ID/);
});

it.each([
  ['上次审查里阻塞上线的问题', 'git-review'],
  ['上次有哪几个问题挡住发布', 'git-review'],
  ['审查一下刚改的退款逻辑', 'git-review'],
  ['previous Git review findings', 'git-review'],
  ['设计过期了吗', 'design-impact'],
  ['帮我查下任务卡在哪了', 'task-diagnosis'],
  ['批量处理表格、跨表对账', 'excel-script'],
  ['only save a functional test draft', 'task-create'],
  ['更新文稿 D17 的 S2', 'deck-revision'],
  ['建一个只读下级', 'sessions'],
  ['给 S17 发原话并要求回复', 'session-followup'],
  ['每周跑一次', 'schedules'],
  ['按任务画个流程图', 'flowchart'],
  ['git commit statistics log contributors', 'team'],
  ['统计每个成员的提交数', 'team'],
  ['git log', 'git-history'],
  ['git commit history', 'git-history'],
  ['只读这个网址，看标题和控制台错误', 'website'],
  ['看看当前标签页的控制台', 'browser'],
  ['selected preview tab console errors', 'browser'],
  ['整理今天的日报', 'workbench-reports'],
  ['查以前的排查笔记', 'workbench-daily'],
])('支持口语用途 %s', (query, name) => {
  expect(guides.search(query, all).items[0]?.name).toBe(name);
});

it('单查批量操作时区分附件与生成文件，由应用运行获批动作，不用命令行定位输入', () => {
  const excel = guides.describe(AssistantToolName.RunExcelScript, all);
  expect(excel.guide).toMatch(/attachment_id.*generated.*file/);
  expect(excel.guide).toMatch(/app runs approved.*actions/i);
  expect(excel.guide).toMatch(/not.*shell/i);
  expect(excel.guide).toContain('checks.counts');
});

it('查看提交历史时可找到项目成员统计，但不会向无权读取团队数据的角色推荐', () => {
  const full = guides.describe('git-history', all);
  expect(full.guide).toContain('team_summary');
  const counts = guides.search('team commits members contribution last 30 days', all).items[0];
  expect(counts).toMatchObject({ name: 'team', description: expect.stringMatching(/team_summary.*project ID/i) });
  expect(guides.describe('team_summary', all).guide).toContain('show_chart');
  const stats = { ...all, visible: new Set(['team_summary']) };
  expect(guides.describe('team_summary', stats).guide).not.toContain('show_chart');
  const partial = { ...all, visible: new Set(['git_log']) };
  expect(guides.describe('git-history', partial).guide).not.toContain('team_summary');
  expect(guides.search('contributors', partial).items.map((item) => item.name)).not.toContain('team');
});

it('查工作流版本后可以直接发现画流程图的方法，获取步骤不主动绘图', () => {
  expect(guides.describe('workflows', all).guide).toContain('show_flowchart');
  const limited = { ...all, visible: new Set(['workflows_get']) };
  expect(guides.describe('workflows', limited).guide).not.toContain('show_flowchart');
});

it('按网址取证与操作选中标签页可从搜索摘要区分，受限角色看不到未授权的入口', () => {
  const search = 'browser open page read console errors';
  const top = guides.search(search, all).items[0];
  expect(top?.name).toBe('website');
  expect(top?.description).toMatch(/read-only/i);
  expect(top?.description).toMatch(/title/i);
  expect(top?.description).toMatch(/console errors/i);
  const website = guides.describe('website', all);
  expect(website.tools.map((tool) => tool.name)).toEqual(['browser_readUrl']);
  expect(website.guide).toContain('read-only');
  expect(website.guide).not.toContain('browser_open');
  const tab = { ...all, visible: new Set(['browser_read']) };
  expect(guides.search(search, tab).items.map((item) => item.name)).not.toContain('website');
  const selected = guides.describe('browser', tab);
  expect(selected.tools.map((tool) => tool.name)).toEqual(['browser_read']);
  expect(selected.guide).toContain('logs.console');
  expect(selected.guide).toContain('logs.requests');
  expect(selected.guide).toMatch(/do not.*fetch/i);
});

it('项目名、服务名和中文用途混搜可找到模块清单与验收入口，受限范围只返回可用能力', () => {
  const partial = { ...all, visible: new Set(['projects_modules']) };
  const hidden = { ...all, visible: new Set<string>() };
  for (const query of ['运费 CatalogProbe 测试 验收 模块', 'CatalogProbe 运费 默认运费查询 只读验收']) {
    const names = guides.search(query, all).items.map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(['java-modules', 'task-create']));
    expect(guides.search(query, partial).items.map((item) => item.name)).toEqual(['java-modules']);
    expect(guides.search(query, hidden).items).toEqual([]);
  }
  const modules = guides.search('发票 / BillingGateway 模块', partial).items;
  expect(modules.map((item) => item.name)).toEqual(['java-modules']);
});

it('精确查原直连名只返回可达短名，不接受执行端、控制入口和其他服务命名', () => {
  const partial = {
    ...all,
    visible: new Set(['gitReviews_get', 'projects_list']),
    direct: new Set(['projects_list', 'gitReviews_start']),
  };
  expect(guides.describe(`${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_get`, partial)).toEqual(
    guides.describe('gitReviews_get', partial),
  );
  expect(guides.search(`${MCP_ASSISTANT_TOOL_PREFIX}projects_list`, partial).items[0]?.name).toBe('projects_list');
  for (const query of [
    'gitReviews_start',
    `${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_start`,
    'gitReviews_nope',
    'agent-workflow_submit_result',
    'agent-workflow_gitReviews_get',
    'external_gitReviews_get',
    'app_call',
    'app_tools',
    'aw-code-review',
  ]) {
    expect(guides.search(query, partial).items).toEqual([]);
    expect(() => guides.describe(query, partial)).toThrow(
      expect.objectContaining({
        code: ErrorCode.McpToolNotAllowed,
        message: 'Application tool or guide is unavailable',
      }),
    );
  }
  expect(
    guides
      .search('', partial)
      .items.map((item) => item.name)
      .sort(),
  ).toEqual(['git-review', 'projects']);
  const reduced = guides.describe('git-review', partial);
  expect(reduced.tools.map(({ name }) => name)).toEqual(['gitReviews_get']);
  expect(reduced.guide).not.toMatch(/gitReviews_(start|stop|list)|target\.kind|decks_create|designs_get/);
  expect(guides.search('', { ...all, visible: new Set() }).items).toEqual([]);
});

it('逐个仅保留一个可见操作，原说明和指南不跨越可见集或内置 Skill 开关', () => {
  for (const { name } of tools) {
    const limited = { ...all, visible: new Set([name]) };
    const groups = guides.search('', limited).items;
    expect(groups).toHaveLength(1);
    const group = groups[0];
    if (!group) throw new Error('Missing guide');
    const view = guides.describe(group.name, limited);
    const descriptions = [
      view.guide,
      ...view.tools.map((tool) => tool.description),
      ...guides.search(name, limited).items.map((item) => item.description),
    ].join('\n');
    const references = descriptions.match(/\b[a-z]\w*_\w+\b/gi) ?? [];
    expect(
      references.filter((key) => all.visible.has(key) && key !== name),
      name,
    ).toEqual([]);
    expect(descriptions).not.toMatch(/agent-workflow[-_]/);
  }
  const bare = { ...all, skills: new Set<string>() };
  expect(guides.describe('git-review', bare).guide).not.toContain('## Git review');
  expect(guides.search(SkillName.DesignGitReview, bare).items).toEqual([]);
  expect(guides.describe('git-review', all).guide).toContain('## Git review');
});

it('只有实际注册定义包含工作区选择器时才说明嵌套字段', () => {
  function withTarget(worktree: Record<string, unknown>) {
    const definitions = tools.map((tool) =>
      tool.name === 'gitReviews_start'
        ? {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...tool.inputSchema.properties,
                target: { oneOf: [{ properties: worktree }] },
              },
            },
          }
        : tool,
    );
    return createToolGuides(definitions, skills).describe('gitReviews_start', all).guide;
  }
  const current = withTarget({ kind: { const: 'worktree' }, workspaceId: { type: 'string' }, main: { const: true } });
  expect(current).toContain('target.workspaceId');
  expect(current).toContain('target.main=true');
  expect(withTarget({ kind: { const: 'worktree' } })).not.toMatch(/workspaceId|target.main/);
});

it('按实际 UTF-8 JSON 字节收缩，单项参数恒完整，过大则明确提示窗口限制', () => {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const utf8 = createToolGuides(
    tools.map((tool) => (tool.name === 'gitReviews_get' ? { ...tool, description: '历史审查报告 🎯' } : tool)),
    skills,
  );
  const result = utf8.describe('gitReviews_get', all);
  expect(size(result)).toBeGreaterThan(JSON.stringify(result).length);
  expect(size(utf8.describe('gitReviews_get', { ...all, maxBytes: size(result) - 1 }))).toBeLessThan(size(result));
  const full = guides.describe('gitReviews_get', all);
  const exact = (maxBytes: number) => guides.describe('gitReviews_get', { ...all, maxBytes });
  expect(exact(size(full))).toEqual(full);
  const smaller = exact(size(full) - 1);
  expect(size(smaller)).toBeLessThanOrEqual(size(full) - 1);
  expect(smaller.tools[0]?.inputSchema).toEqual(full.tools[0]?.inputSchema);
  const limit = 400;
  const compact = guides.describe('git-review', { ...all, maxBytes: limit });
  expect(compact.narrow).toBe(true);
  expect(compact.tools).toEqual([]);
  expect(size(compact)).toBeLessThanOrEqual(limit);
  for (const name of REVIEW) expect(compact.guide).toContain(name);
  const index = guides.search('', { ...all, maxBytes: limit });
  expect(index.narrow).toBe(true);
  expect(index.items.length).toBeGreaterThan(0);
  expect(size(index)).toBeLessThanOrEqual(limit);
  expect(() => exact(1)).toThrow(expect.objectContaining({ code: ErrorCode.AttemptContextBudget }));
  expect(() => guides.search('git-review', { ...all, maxBytes: 1 })).toThrow(
    expect.objectContaining({ code: ErrorCode.AttemptContextBudget }),
  );
});

it('启动时拒绝遗漏、重复、未关联操作、缺失说明或内置章节，接受明确排除的原生 Skill', () => {
  const first = tools[0];
  if (!first) throw new Error('Missing tools');
  expect(() => createToolGuides(tools.slice(1), skills)).toThrow(/reference/);
  expect(() => createToolGuides([...tools, first], skills)).toThrow(/duplicate/);
  expect(() => createToolGuides([...tools, { ...first, name: 'unregistered' }], skills)).toThrow(/no guide/);
  expect(() => createToolGuides([{ ...first, description: ' ' }, ...tools.slice(1)], skills)).toThrow(/Invalid/);
  const incomplete = skills.map((skill) =>
    skill.name === SkillName.DesignGitReview ? { ...skill, source: '# Changed heading' } : skill,
  );
  expect(() => createToolGuides(tools, incomplete)).toThrow(/section/);
  const only = createToolGuides(
    tools,
    skills.filter((skill) => skill.name === SkillName.DesignGitReview),
  );
  expect(only.search(SkillName.OfficeDocs, all).items).toEqual([]);
  expect(only.describe('git-review', all).guide).toContain('## Git review');
});

it('手选方法的预算只够列章节时，保留显式加载入口，不能把索引标成已读正文', () => {
  const scope = { ...all, maxBytes: 800 };
  const index = guides.describe(SkillName.TaskRequirement, scope);
  expect(index.narrow).toBe(true);
  expect(index.guide).not.toContain('# Writing the requirement');
  expect(() => guides.describe(SkillName.TaskRequirement, { ...scope, preload: true })).toThrow(
    expect.objectContaining({ code: ErrorCode.AttemptContextBudget }),
  );
  expect(guides.describe(SkillName.TaskRequirement, { ...all, preload: true }).guide).toContain(
    '# Writing the requirement',
  );
});
