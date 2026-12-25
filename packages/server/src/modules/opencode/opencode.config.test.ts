import { pathToFileURL } from 'node:url';
import { AGENT_SKILLS_MAX, ASSISTANT_SKILLS_MAX, PromptName, SkillName } from '@aw/builtin';
import {
  AttemptKind,
  BashPolicy,
  DESIGN_ATTEMPT_KINDS,
  FUNCTIONAL_TEST_NODE,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  MCP_TOOL_PREFIX,
  MCP_TOOL_TIMEOUT_MS,
  McpToolName,
  OPENCODE_AGENT_NAME,
  OPENCODE_ASSISTANT_AGENT,
  OPENCODE_DATABASE_INVESTIGATOR_AGENT,
  RoleBaseAgent,
  readonlyBashRules,
  SessionAgent,
} from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildOpencodeConfig,
  type OpencodeConfigInput,
  opencodeLaunchEnv,
  sessionPermissionRules,
} from './opencode.config.ts';

// The generated configuration is the product here, so snapshots are the assertion (07 §3.3).
const PLUGIN_FILE = '/Applications/Agent Workflow.app/Contents/Resources/opencode-plugin/agent-workflow-bridge.js';
const SKILLS_DIR = '/Applications/Agent Workflow.app/Contents/Resources/skills';

function configInput(shell: string | undefined, offline = false): OpencodeConfigInput {
  const prompts = Object.fromEntries(Object.values(PromptName).map((name) => [name, `<${name}.md>`]));
  return {
    mcpUrl: 'http://127.0.0.1:4000/mcp/exec',
    mcpToken: 'mcp-token',
    assistantMcpUrl: 'http://127.0.0.1:4000/mcp/assistant',
    assistantMcpToken: 'assistant-token',
    pluginFile: PLUGIN_FILE,
    skillsDir: SKILLS_DIR,
    prompts: prompts as Record<PromptName, string>,
    shell,
    offline,
  };
}

const config = (shell: string | undefined, offline = false) => buildOpencodeConfig(configInput(shell, offline));

/** The `skill` rule of each agent in the generated configuration, which is plain JSON for opencode. */
const agentSkillRules = z.record(
  z.string(),
  z.object({
    permission: z.object({
      skill: z.union([z.literal('deny'), z.record(z.string(), z.enum(['allow', 'deny']))]).optional(),
    }),
  }),
);

const editOptions = {
  editApi: 'http://127.0.0.1:4000/internal/context/edits',
  editToken: 'mcp-token',
  buildAgent: 'aw-development-build',
};
describe('opencode 配置生成', () => {
  it('注入两套 MCP、基础与临时 agent 与 bridge 插件', () => {
    // The plugin URL depends on the platform's absolute paths (a drive letter on Windows).
    const { plugin, ...rest } = config(undefined);
    expect(plugin).toEqual([[pathToFileURL(PLUGIN_FILE).href, editOptions]]);
    expect(rest).toMatchSnapshot();
  });

  it('内置 MCP 服务显式配置长超时，避免 OpenCode 默认 60s 截断读图、文档与数据库调查工具', () => {
    const defaultCfg = config(undefined);
    expect(defaultCfg.mcp[MCP_SERVER_NAME].timeout).toBe(MCP_TOOL_TIMEOUT_MS);
    expect(defaultCfg.mcp[MCP_ASSISTANT_SERVER_NAME].timeout).toBe(MCP_TOOL_TIMEOUT_MS);

    const extended = buildOpencodeConfig({ ...configInput(undefined, false), mcpTimeoutMs: 5_400_000 });
    expect(extended.mcp[MCP_SERVER_NAME].timeout).toBe(5_400_000);
    expect(extended.mcp[MCP_ASSISTANT_SERVER_NAME].timeout).toBe(5_400_000);
  });

  it('预算回调只注入通过预研的运行时，其他可托管版本照常启动', () => {
    const input = configInput(undefined, false);
    const plugin = (runtimeVersion: string) => buildOpencodeConfig({ ...input, runtimeVersion }).plugin;
    expect(plugin('1.18.0')).toEqual([[pathToFileURL(PLUGIN_FILE).href, editOptions]]);
    expect(plugin('1.19.0')).toEqual([
      [
        pathToFileURL(PLUGIN_FILE).href,
        {
          ...editOptions,
          contextApi: 'http://127.0.0.1:4000/internal/context/',
          contextToken: input.mcpToken,
        },
      ],
    ]);
  });

  it('固定 shell 时注入 shell（Windows 上的 Git Bash，D72），否则不设置', () => {
    expect(config('C:\\Program Files\\Git\\bin\\bash.exe').shell).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect('shell' in config(undefined)).toBe(false);
  });

  it('注入应用自带的 skill 目录；各 agent 只放行分配给它的 skill，拒绝全部的规则在最前（D207、D212）', () => {
    const { skills, agent } = config(undefined);
    expect(skills).toEqual({ paths: [SKILLS_DIR] });
    // Tool-free companion and delegated processing agents deny every tool already.
    const rules = Object.entries(agentSkillRules.parse(agent)).flatMap(([name, a]) =>
      a.permission.skill === undefined ? [] : [[name, a.permission.skill] as const],
    );
    expect(rules).toHaveLength(Object.values(SessionAgent).length + 2);
    for (const [name, rule] of rules) {
      if (rule === 'deny') continue;
      const [first, ...allowed] = Object.entries(rule);
      expect(first).toEqual(['*', 'deny']);
      expect(allowed.every(([, action]) => action === 'allow')).toBe(true);
      expect(allowed.length).toBeLessThanOrEqual(
        name === OPENCODE_ASSISTANT_AGENT ? ASSISTANT_SKILLS_MAX : AGENT_SKILLS_MAX,
      );
    }
    expect(Object.fromEntries(rules)[OPENCODE_ASSISTANT_AGENT]).toEqual({
      '*': 'deny',
      [SkillName.TaskRequirement]: 'allow',
      [SkillName.TaskDiagnosis]: 'allow',
      [SkillName.RecurringWork]: 'allow',
      [SkillName.OfficeDocs]: 'allow',
      [SkillName.AssistantCharts]: 'allow',
      [SkillName.AssistantPreview]: 'allow',
      [SkillName.ImageAnalysis]: 'allow',
      [SkillName.AssistantMemory]: 'allow',
      [SkillName.DbReadonly]: 'allow',
      [SkillName.TaskDelivery]: 'allow',
      [SkillName.DesignGitReview]: 'allow',
      [SkillName.Workbench]: 'allow',
    });
  });

  it('启动 opencode 时始终跳过 .claude 与 .agents 下的 skill（D207），与离线开关无关', () => {
    for (const offline of [false, true]) {
      expect(opencodeLaunchEnv(configInput(undefined, offline))).toMatchObject({
        OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      });
    }
  });

  it('离线环境下隐藏 opencode 自带的 provider、禁用 websearch（D168），在线时不设置', () => {
    const { provider, permission } = config(undefined, true);
    expect({ provider, permission }).toMatchSnapshot();
    const online = config(undefined);
    expect('provider' in online || 'permission' in online).toBe(false);
  });

  it.each(Object.values(BashPolicy))('ai.bashPolicy = %s 时各 agent 的会话 bash 规则', (policy) => {
    const rules = Object.fromEntries(
      Object.values(RoleBaseAgent).map((base) => [base, sessionPermissionRules(base, policy)]),
    );
    expect(rules).toMatchSnapshot();
  });

  it('设计会话使用独立的只读 Bash 规则，项目授权和测试命令不会扩大权限', () => {
    expect(
      sessionPermissionRules(SessionAgent.Designer, BashPolicy.Auto, {
        allowedBash: ['node *'],
        checkCommands: ['pnpm test'],
        web: true,
      }),
    ).toEqual(readonlyBashRules());
  });

  it.each(DESIGN_ATTEMPT_KINDS)('设计尝试 %s 只在可读取数据库元数据时开放两个工具', (designKind) => {
    const normal = sessionPermissionRules(SessionAgent.Designer, BashPolicy.Auto, { designKind });
    const dataExplorer = sessionPermissionRules(SessionAgent.Designer, BashPolicy.Auto, {
      designKind,
      designDatabaseMetadata: true,
    });
    expect(normal.map(({ permission }) => permission)).not.toContain(
      `${MCP_TOOL_PREFIX}${McpToolName.DbListConnections}`,
    );
    expect(normal.map(({ permission }) => permission)).not.toContain(`${MCP_TOOL_PREFIX}${McpToolName.DbDescribe}`);
    expect(dataExplorer.map(({ permission }) => permission)).not.toContain(`${MCP_TOOL_PREFIX}${McpToolName.DbQuery}`);
    const baseline = new Set(normal.map(({ permission }) => permission));
    const added = dataExplorer.filter(({ permission }) => !baseline.has(permission));
    expect(added).toEqual(
      designKind === AttemptKind.DesignGenerate || designKind === AttemptKind.DesignRevise
        ? [
            { permission: 'skill', action: 'allow', pattern: SkillName.DbReadonly },
            { permission: `${MCP_TOOL_PREFIX}${McpToolName.DbListConnections}`, action: 'allow', pattern: '*' },
            { permission: `${MCP_TOOL_PREFIX}${McpToolName.DbDescribe}`, action: 'allow', pattern: '*' },
          ]
        : [],
    );
  });

  it('数据库分析员是专职只读节点，委派调查会话禁止直接工具访问', () => {
    const { agent } = config(undefined);
    expect(agent[OPENCODE_DATABASE_INVESTIGATOR_AGENT].permission).toEqual({ '*': 'deny' });
    expect(agent[OPENCODE_AGENT_NAME[SessionAgent.DatabaseAnalyst]]).toMatchObject({
      prompt: '<protocol-database-analyst.md>',
      permission: { '*': 'deny', [`${MCP_TOOL_PREFIX}investigate_database`]: 'allow' },
    });
    const rules = sessionPermissionRules(SessionAgent.DatabaseAnalyst, BashPolicy.Auto, {
      allowedBash: ['mysql *'],
      checkCommands: ['psql'],
    });
    expect(rules[0]).toMatchObject({ permission: '*', action: 'deny' });
    expect(rules.filter(({ action }) => action === 'allow').map(({ permission }) => permission)).toEqual([
      ...[
        McpToolName.GetTaskContext,
        McpToolName.GetSubmissionGuide,
        McpToolName.DbListConnections,
        McpToolName.DbDescribe,
        McpToolName.DbQuery,
        McpToolName.InvestigateDatabase,
        McpToolName.SearchDesigns,
        McpToolName.ReadDesignSection,
        McpToolName.Recall,
        McpToolName.ReadAttachment,
        McpToolName.AskUser,
        McpToolName.ReportProgress,
        McpToolName.SubmitResult,
      ].map((tool) => `${MCP_TOOL_PREFIX}${tool}`),
      'skill',
      'skill',
    ]);
  });

  it('知识研究员只有在打开网络检索时才放行 webfetch 与 websearch，且排在最后', () => {
    const off = sessionPermissionRules(SessionAgent.Researcher, BashPolicy.Auto);
    const on = sessionPermissionRules(SessionAgent.Researcher, BashPolicy.Auto, { web: true });
    expect(off).toEqual(readonlyBashRules());
    expect(on.slice(0, off.length)).toEqual(off);
    expect(on.slice(off.length)).toEqual([
      { permission: 'webfetch', pattern: '*', action: 'allow' },
      { permission: 'websearch', pattern: '*', action: 'allow' },
    ]);
  });

  it('按功能测试阶段授权 Skill 和专用工具，拒绝原生写入、命令与直接浏览器操作', () => {
    for (const [node, tool] of [
      [FUNCTIONAL_TEST_NODE.Import, McpToolName.TestCaseSave],
      [FUNCTIONAL_TEST_NODE.Environment, McpToolName.TestEnvironmentPrepare],
      [FUNCTIONAL_TEST_NODE.Execute, McpToolName.TestCaseRun],
      [FUNCTIONAL_TEST_NODE.Report, McpToolName.TestReportSubmit],
    ] as const) {
      const rules = sessionPermissionRules(SessionAgent.Executor, BashPolicy.Auto, { functionalTestNode: node });
      expect(rules[0]).toEqual({ permission: '*', action: 'deny', pattern: '*' });
      expect(rules.filter(({ permission }) => permission === 'skill').map(({ pattern }) => pattern)).toContain(
        SkillName.FunctionalTesting,
      );
      const allowed = rules.filter(({ action }) => action === 'allow').map(({ permission }) => permission);
      expect(allowed).toContain(`${MCP_TOOL_PREFIX}${tool}`);
      for (const reader of ['read', 'glob', 'grep']) {
        expect(allowed.includes(reader)).toBe(node === FUNCTIONAL_TEST_NODE.Environment);
      }
      expect(allowed).not.toContain('bash');
      expect(allowed).not.toContain('edit');
      expect(allowed).not.toContain(`${MCP_TOOL_PREFIX}${McpToolName.BrowserOpen}`);
      expect(allowed).not.toContain(`${MCP_TOOL_PREFIX}${McpToolName.WriteTaskDocx}`);
      if (node !== FUNCTIONAL_TEST_NODE.Execute) {
        expect(allowed).not.toContain(`${MCP_TOOL_PREFIX}${McpToolName.TestCaseRun}`);
      }
    }
  });

  it('离线环境下打开网络检索只放行 webfetch（读内网网页），不放行 websearch（D168）', () => {
    const off = sessionPermissionRules(SessionAgent.Researcher, BashPolicy.Auto);
    const on = sessionPermissionRules(SessionAgent.Researcher, BashPolicy.Auto, { web: true, offline: true });
    expect(on.slice(off.length)).toEqual([{ permission: 'webfetch', pattern: '*', action: 'allow' }]);
  });
});
