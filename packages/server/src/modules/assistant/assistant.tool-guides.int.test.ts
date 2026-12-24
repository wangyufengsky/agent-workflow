import { ASSISTANT_SKILLS, SkillName } from '@aw/builtin';
import { type BuiltinSkillDTO, ErrorCode, getSkillCatalogOp, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { beforeAll, expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { createToolGuides, type ToolGuideScope } from './assistant.tool-guides.ts';

const tools: Tool[] = [];
let skills: BuiltinSkillDTO[];
let guides: ReturnType<typeof createToolGuides>;
let all: ToolGuideScope;
const REVIEW = ['gitReviews_list', 'gitReviews_get', 'gitReviews_start', 'gitReviews_stop'];

beforeAll(async () => {
  const app = await createTestApp();
  try {
    const mcp = await connectMcp(app.assistantMcpUrl, app.app.assistantMcpToken);
    try {
      let cursor: string | undefined;
      do {
        const page = await mcp.listTools(cursor ? { cursor } : {});
        tools.push(...page.tools.filter(({ name }) => name !== 'app_tools' && name !== 'app_call'));
        cursor = page.nextCursor;
      } while (cursor);
      skills = (await app.call(getSkillCatalogOp, {})).body.builtin;
      guides = createToolGuides(tools, skills);
      all = { visible: new Set(tools.map((tool) => tool.name)), direct: new Set(), maxBytes: 1024 * 1024 };
    } finally {
      await mcp.close();
    }
  } finally {
    await app.close();
  }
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
  expect(review.guide).toContain('project ID');
  expect(review.guide).toContain('reviewId');
  expect(review.guide).toContain('merge base');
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
])('支持口语用途 %s', (query, name) => {
  expect(guides.search(query, all).items[0]?.name).toBe(name);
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
