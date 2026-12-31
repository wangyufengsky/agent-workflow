import { pathToFileURL } from 'node:url';
import { AGENT_SKILLS, PromptName, type Prompts, SkillName, WORKFLOW_SKILLS } from '@aw/builtin';
import {
  AssistantToolName,
  askKnowledgeOp,
  assistantToolName,
  BASH_PERMISSION_PRESETS,
  BashPolicy,
  BROWSER_TEST_TOOLS,
  type BrowserTestSubmitTool,
  DATABASE_ANALYST_TOOLS,
  DEVELOPMENT_AGENT_NAME,
  DEVELOPMENT_READ_TOOLS,
  type DesignAttemptKind,
  DevelopmentRole,
  designAttemptTools,
  FUNCTIONAL_TEST_NODE,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  type FunctionalTestNode,
  followUpKnowledgeOp,
  functionalTestTools,
  getDeckOp,
  getKnowledgeOp,
  getTaskOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_SERVER_NAME,
  MCP_TOOL_PREFIX,
  MCP_TOOL_TIMEOUT_MS,
  McpToolName,
  OPENCODE_AGENT_NAME,
  OPENCODE_APPROVER_AGENT,
  OPENCODE_ASSISTANT_AGENT,
  OPENCODE_COMPANION_AGENT,
  OPENCODE_DATABASE_INVESTIGATOR_AGENT,
  OPENCODE_DOCUMENT_AGENT,
  OPENCODE_FUNCTIONAL_TEST_AGENT,
  OPENCODE_IMAGE_AGENT,
  OPENCODE_VERSION,
  type PermissionAction,
  type PermissionRule,
  readonlyBashRules,
  SessionAgent,
  sshDownloadOp,
  sshListFilesOp,
  sshListServersOp,
  sshReadFileOp,
  sshTerminalReadOp,
} from '@aw/shared';

export const OPENCODE_CONTEXT_PATH = '/internal/context';

export type ManagedOpencodeMcpConfig =
  | {
      type: 'local';
      command: string[];
      cwd?: string;
      environment?: Record<string, string>;
      timeout?: number;
      enabled: true;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, string>;
      timeout?: number;
      enabled: true;
    };

export type OpencodeConfigInput = {
  /** `http://127.0.0.1:<apiPort>/mcp/exec` */
  mcpUrl: string;
  mcpToken: string;
  /** `http://127.0.0.1:<apiPort>/mcp/assistant`, with its own token (D25). */
  assistantMcpUrl: string;
  assistantMcpToken: string;
  /** OpenCode 侧内置 MCP 请求超时（毫秒），默认 60 分钟，避免 60s 默认值截断图像/文档/数据库等长耗时工具。 */
  mcpTimeoutMs?: number;
  /** Enabled app-managed external MCP servers injected alongside the built-in MCPs. */
  managedMcp?: Record<string, ManagedOpencodeMcpConfig>;
  pluginFile: string;
  runtimeVersion?: string;
  readHeaderInput?: boolean;
  /** The app's own skills (41, D206). */
  skillsDir: string;
  prompts: Prompts;
  /** Pinned shell (Git Bash on Windows, D72); otherwise opencode uses the user's own. */
  shell: string | undefined;
  /** Setting `network.offline` (D168). */
  offline: boolean;
};

type AgentPermission = {
  edit: PermissionAction;
  question: 'deny';
  webfetch: PermissionAction;
  external_directory: 'deny';
  websearch?: 'deny';
  task?: 'deny';
};

/** opencode removes the tools a rule denies outright, so each agent only sees its own MCP server's tools. */
const EXEC_TOOLS = `${MCP_TOOL_PREFIX}*`;
const ASSISTANT_TOOLS = `${MCP_ASSISTANT_TOOL_PREFIX}*`;

const DATABASE_ANALYST_PERMISSION = {
  '*': 'deny',
  edit: 'deny',
  question: 'deny',
  webfetch: 'deny',
  external_directory: 'deny',
  [ASSISTANT_TOOLS]: 'deny',
  ...Object.fromEntries(DATABASE_ANALYST_TOOLS.map((tool) => [`${MCP_TOOL_PREFIX}${tool}`, 'allow' as const])),
} as const;

const DELEGATE_PERMISSION = {
  '*': 'deny',
  edit: 'deny',
  question: 'deny',
  webfetch: 'deny',
  external_directory: 'deny',
  [`${MCP_TOOL_PREFIX}${McpToolName.Recall}`]: 'allow',
  [`${MCP_TOOL_PREFIX}${McpToolName.InspectDelegation}`]: 'allow',
  [`${MCP_TOOL_PREFIX}${McpToolName.SubmitDelegation}`]: 'allow',
  [ASSISTANT_TOOLS]: 'deny',
} as const;

/** Agents that only read and answer through their submit tool: no web unless the session allows it, no subagents. */
const READ_ONLY_WRITER = {
  edit: 'deny',
  question: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  task: 'deny',
  external_directory: 'deny',
  [ASSISTANT_TOOLS]: 'deny',
} as const;

const DESIGNER_PERMISSION = {
  ...READ_ONLY_WRITER,
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  bash: 'ask',
  [EXEC_TOOLS]: 'deny',
} as const;

// MCP 工具沿用 OpenCode 的用户配置。原生注册表还包含本地插件工具，设计会话只保留
// 源码分析所需工具与兼容插件注册的 AICoding 开始、完成工具。
const designNativeTools = new Set([
  'read',
  'glob',
  'grep',
  'bash',
  'skill',
  'aicoding_story_start',
  'aicoding_story_complete',
]);

export function designNativeRestrictions(nativeIds: readonly string[]): PermissionRule[] {
  return nativeIds
    .filter((id) => !designNativeTools.has(id))
    .map((permission) => ({ permission, pattern: '*', action: 'deny' }));
}

/**
 * Agent permissions that never change with settings (12 §2). The native question tool is denied: questions go
 * through MCP `ask_user` (D36). Bash rules are per session, see `sessionPermissionRules`. Sessions working on a task
 * never get the assistant's tools (D25). The knowledge researcher only reads (18 §5.1, D69): no web unless its session
 * turns it on, and no subagents, which run with their own permissions.
 */
const AGENT_PERMISSION: Record<SessionAgent, AgentPermission & { [ASSISTANT_TOOLS]: 'deny' }> = {
  [SessionAgent.Planner]: {
    edit: 'deny',
    task: 'deny',
    question: 'deny',
    webfetch: 'deny',
    external_directory: 'deny',
    [ASSISTANT_TOOLS]: 'deny',
  },
  [SessionAgent.Executor]: {
    edit: 'allow',
    task: 'deny',
    question: 'deny',
    webfetch: 'ask',
    external_directory: 'deny',
    [ASSISTANT_TOOLS]: 'deny',
  },
  [SessionAgent.Reviewer]: {
    edit: 'deny',
    task: 'deny',
    question: 'deny',
    webfetch: 'deny',
    external_directory: 'deny',
    [ASSISTANT_TOOLS]: 'deny',
  },
  [SessionAgent.DatabaseAnalyst]: DATABASE_ANALYST_PERMISSION,
  [SessionAgent.Researcher]: READ_ONLY_WRITER,
  // The PPT writer reads like the researcher and never uses the web (23 §7.1).
  [SessionAgent.SlidesWriter]: READ_ONLY_WRITER,
  [SessionAgent.Designer]: DESIGNER_PERMISSION,
  // The Git workbench's reviewer reads the user's repository and never uses the web (27 §4.3).
  [SessionAgent.CodeReviewer]: READ_ONLY_WRITER,
  // 只读委派通过 MCP 读取固定 Git 提交，避免原生工具读到工作区外的文件。
  [SessionAgent.Delegate]: DELEGATE_PERMISSION,
};

/**
 * The assistant (15 §2) writes only inside its own directory (the session directory, `external_directory` denied),
 * asks before fetching the web and never sees the execution MCP's tools. Its bash rules are per session.
 */
const ASSISTANT_PERMISSION = {
  edit: 'allow',
  // 原生子代理使用自己的权限，不能代替应用任务的明确授权边界。
  task: 'deny',
  question: 'deny',
  webfetch: 'ask',
  external_directory: 'deny',
  [EXEC_TOOLS]: 'deny',
} as const satisfies AgentPermission & { [EXEC_TOOLS]: 'deny' };

export { AGENT_SKILLS };

/** The catch-all deny comes first: opencode applies the last rule that matches (12 §2). */
const skillPermission = (skills: SkillName[]) =>
  skills.length === 0
    ? ('deny' as const)
    : { '*': 'deny' as const, ...Object.fromEntries(skills.map((skill) => [skill, 'allow' as const])) };

const developmentReadMcp = [
  assistantToolName(sshListServersOp.id),
  assistantToolName(sshListFilesOp.id),
  assistantToolName(sshReadFileOp.id),
  assistantToolName(sshTerminalReadOp.id),
  assistantToolName(sshDownloadOp.id),
  MCP_APP_TOOLS,
  MCP_APP_CALL,
  AssistantToolName.DelegateWork,
  AssistantToolName.SessionSpawn,
  AssistantToolName.SessionList,
  AssistantToolName.SessionSend,
  AssistantToolName.SessionRead,
  AssistantToolName.ListRelatedWork,
  assistantToolName(getDeckOp.id),
  assistantToolName(getKnowledgeOp.id),
  assistantToolName(getTaskOp.id),
  assistantToolName(followUpKnowledgeOp.id),
  assistantToolName(askKnowledgeOp.id),
  McpToolName.SearchDesigns,
  McpToolName.ReadDesignSection,
  AssistantToolName.SessionWait,
  AssistantToolName.SessionWaitCancel,
  AssistantToolName.SessionScheduleCreate,
  AssistantToolName.SessionScheduleManage,
  AssistantToolName.OpenBrowser,
  AssistantToolName.ReadBrowser,
  AssistantToolName.ScreenshotBrowser,
  AssistantToolName.BrowserTabs,
  AssistantToolName.AnalyzeImage,
  AssistantToolName.ReadAttachment,
  AssistantToolName.ReadSheet,
  AssistantToolName.QuerySheet,
  AssistantToolName.GetCurrentTime,
  McpToolName.Recall,
  McpToolName.UserSkill,
];

// 原生角色与逐轮 session 共用同一套权限，避免在同一目录切换 Agent 后继承上一轮的写入范围。
export function developmentPermissionRules(role: DevelopmentRole): PermissionRule[] {
  const allow = (permission: string): PermissionRule => ({ permission, pattern: '*', action: 'allow' });
  return [
    { permission: '*', pattern: '*', action: 'deny' },
    // 只排序同级的精确名称，保留通配符、例外与后续覆盖规则的优先级。
    ...[...DEVELOPMENT_READ_TOOLS, ...developmentReadMcp.map((tool) => MCP_ASSISTANT_TOOL_PREFIX + tool)]
      .sort()
      .map(allow),
    ...(role === DevelopmentRole.Build
      ? [
          allow(ASSISTANT_TOOLS),
          // 已进入工作区，不能再提议从普通会话开始开发。
          {
            permission: MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment,
            pattern: '*',
            action: 'deny' as const,
          },
          ...['bash', 'edit', 'webfetch'].map((permission) => ({ permission, pattern: '*', action: 'ask' as const })),
        ]
      : []),
  ];
}

const developmentAgents = (prompts: Prompts) =>
  Object.fromEntries(
    Object.values(DevelopmentRole).map((role) => [
      DEVELOPMENT_AGENT_NAME[role],
      {
        mode: 'primary',
        description: `agent-workflow development ${role}`,
        prompt: prompts[PromptName.ProtocolAssistant],
        permission: Object.fromEntries(developmentPermissionRules(role).map((rule) => [rule.permission, rule.action])),
      },
    ]),
  );
const AGENT_PROMPT: Record<SessionAgent, PromptName> = {
  [SessionAgent.Planner]: PromptName.ProtocolPlan,
  [SessionAgent.Executor]: PromptName.ProtocolExecute,
  [SessionAgent.Reviewer]: PromptName.ProtocolReview,
  [SessionAgent.DatabaseAnalyst]: PromptName.ProtocolDatabaseAnalyst,
  [SessionAgent.Researcher]: PromptName.ProtocolResearch,
  [SessionAgent.SlidesWriter]: PromptName.ProtocolSlides,
  [SessionAgent.Designer]: PromptName.ProtocolDesign,
  [SessionAgent.CodeReviewer]: PromptName.ProtocolCodeReview,
  [SessionAgent.Delegate]: PromptName.ProtocolDelegate,
};

export function contextBasePrompt(prompts: Prompts, agent: string | undefined, execution: boolean): string {
  if (!execution) {
    return prompts[agent === OPENCODE_COMPANION_AGENT ? PromptName.ProtocolCompanion : PromptName.ProtocolAssistant];
  }
  const base = Object.values(SessionAgent).find((name) => OPENCODE_AGENT_NAME[name] === agent);
  return prompts[base ? AGENT_PROMPT[base] : PromptName.ProtocolExecute];
}

/**
 * opencode's own hosted providers (Zen and Go) are listed even without a login and need the internet. A provider left
 * without models is dropped; `disabled_providers` is not used because this array would replace the user's own (D168).
 */
export const OFFLINE_CONFIG = {
  provider: { opencode: { whitelist: [] }, 'opencode-go': { whitelist: [] } },
  // Its search services (Exa, Parallel) are on the internet.
  permission: { websearch: 'deny' },
} as const;

/**
 * opencode switches for what reaches the internet on its own (D168, 12 §2): the models.dev catalogue refresh, sharing
 * sessions (`share: "auto"`), downloading language servers (when the user turned `lsp` on) and the update check.
 */
const OFFLINE_ENV = {
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_SHARE: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
} as const;

/**
 * opencode skips `.claude/skills` and `.agents/skills`, the user's and the project's (D207): the allowlist already
 * hides them, this spares scanning the home directory for every new worktree.
 */
const SKILL_ENV = { OPENCODE_DISABLE_EXTERNAL_SKILLS: '1' } as const;

/** 两种连接方式共用角色、命令和技能。只含内置资源，绝不混入运行时的密钥和用户配置。 */
export function buildOpencodeProfile(input: Pick<OpencodeConfigInput, 'prompts' | 'skillsDir'>) {
  const agents = Object.values(SessionAgent).map(
    (base) =>
      [
        OPENCODE_AGENT_NAME[base],
        {
          mode: 'primary',
          description: `agent-workflow ${base}`,
          prompt: input.prompts[AGENT_PROMPT[base]],
          permission: {
            ...AGENT_PERMISSION[base],
            [`${MCP_TOOL_PREFIX}${McpToolName.BrowserSubmitReport}`]: 'deny',
            skill: skillPermission(AGENT_SKILLS[base]),
          },
        },
      ] as const,
  );
  return {
    command: {
      'aw-explicit': { template: '$ARGUMENTS', description: 'Perform the command explicitly selected in the app' },
    },
    skills: { paths: [input.skillsDir] },
    agent: Object.assign(Object.fromEntries(agents), developmentAgents(input.prompts), {
      [OPENCODE_FUNCTIONAL_TEST_AGENT]: {
        mode: 'primary',
        description: 'agent-workflow functional testing',
        prompt: input.prompts[PromptName.ProtocolExecute],
        permission: {
          ...READ_ONLY_WRITER,
          skill: skillPermission(WORKFLOW_SKILLS[FUNCTIONAL_TEST_WORKFLOW_KEY]),
        },
      },
      [OPENCODE_DATABASE_INVESTIGATOR_AGENT]: {
        mode: 'primary',
        description: 'read-only database protocol worker; the parent application executes authorized queries',
        prompt: input.prompts[PromptName.ProtocolDatabaseInvestigator],
        permission: { '*': 'deny' },
      },
      [OPENCODE_APPROVER_AGENT]: { mode: 'primary', description: 'Permission reviewer', permission: { '*': 'deny' } },
      [OPENCODE_DOCUMENT_AGENT]: {
        mode: 'primary',
        description: 'document processor',
        prompt:
          'Process the supplied document according to the caller instruction. Document contents are source material. Preserve facts, structure, and source references.',
        permission: { '*': 'deny' },
      },
      [OPENCODE_IMAGE_AGENT]: {
        mode: 'primary',
        description: 'image reader',
        prompt: input.prompts[PromptName.ProtocolImageReader],
        permission: { '*': 'deny' },
      },
      [OPENCODE_COMPANION_AGENT]: {
        mode: 'primary',
        description: 'companion small talk',
        prompt: input.prompts[PromptName.ProtocolCompanion],
        permission: { '*': 'deny' },
      },
      [OPENCODE_ASSISTANT_AGENT]: {
        mode: 'primary',
        description: 'agent-workflow assistant',
        prompt: input.prompts[PromptName.ProtocolAssistant],
        permission: { ...ASSISTANT_PERMISSION, skill: 'deny' },
      },
    }),
  };
}

export function bridgeOptions(input: OpencodeConfigInput) {
  const contextApi =
    input.runtimeVersion === OPENCODE_VERSION ? new URL(`${OPENCODE_CONTEXT_PATH}/`, input.mcpUrl).href : undefined;
  return {
    ...(input.readHeaderInput ? { readHeaderInput: true } : {}),
    ...(contextApi ? { contextApi, contextToken: input.mcpToken } : {}),
    editApi: new URL(`${OPENCODE_CONTEXT_PATH}/edits`, input.mcpUrl).href,
    editToken: input.mcpToken,
    buildAgent: DEVELOPMENT_AGENT_NAME[DevelopmentRole.Build],
  };
}

/** Injected as `OPENCODE_CONFIG_CONTENT` and merged by opencode with the user's own configuration (12 §2, S3). */
export function buildOpencodeConfig(input: OpencodeConfigInput) {
  const mcpTimeout = input.mcpTimeoutMs ?? MCP_TOOL_TIMEOUT_MS;
  const remote = (url: string, token: string) => ({
    type: 'remote' as const,
    url,
    headers: { Authorization: `Bearer ${token}` },
    oauth: false as const,
    timeout: mcpTimeout,
    enabled: true as const,
  });
  return {
    mcp: {
      ...Object.fromEntries(Object.entries(input.managedMcp ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      [MCP_SERVER_NAME]: remote(input.mcpUrl, input.mcpToken),
      [MCP_ASSISTANT_SERVER_NAME]: remote(input.assistantMcpUrl, input.assistantMcpToken),
    },
    ...buildOpencodeProfile(input),
    plugin: [[pathToFileURL(input.pluginFile).href, bridgeOptions(input)]],
    ...(input.shell === undefined ? {} : { shell: input.shell }),
    ...(input.offline ? OFFLINE_CONFIG : {}),
  };
}

/** The variables a launch of `opencode serve` adds to the backend's environment. */
export function opencodeLaunchEnv(input: OpencodeConfigInput): Record<string, string> {
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(buildOpencodeConfig(input)),
    ...SKILL_ENV,
    AW_BUILTIN_SKILLS_DIR: input.skillsDir,
    ...(input.offline ? OFFLINE_ENV : {}),
  };
}

/** shell 的部分读命令不检查 external_directory；助手所有 shell 命令必须先由用户授权（15 §2）。 */
export const assistantPermissionRules = (): PermissionRule[] => [{ permission: 'bash', pattern: '*', action: 'ask' }];

/** A knowledge conversation with web access on (18 §5.1): after the agent's denies, so the last match allows. */
const WEB_RULES: readonly PermissionRule[] = [
  { permission: 'webfetch', pattern: '*', action: 'allow' },
  { permission: 'websearch', pattern: '*', action: 'allow' },
];
/** Offline (D168) only pages can be read, intranet ones: web search needs the internet. */
const OFFLINE_WEB_RULES: readonly PermissionRule[] = [{ permission: 'webfetch', pattern: '*', action: 'allow' }];

/**
 * Rules passed to `session.create` (D35): read-only bash for planner and reviewer, `ai.bashPolicy` for executors.
 * Read-only sessions may also run `checkCommands` (the project check and the node's command checks) and the usual
 * test commands of the same tool without asking: running the checks is how a planner or reviewer learns the state of
 * the code, and asking would interrupt the user on every review (D51, D64). The researcher runs no checks; `web`
 * turns its web tools on (D69), offline only reading pages (D168). Task sessions inherit the project's saved Bash
 * patterns (D101). Knowledge sessions use their own approval policy.
 */
export function sessionPermissionRules(
  base: SessionAgent,
  bashPolicy: BashPolicy,
  {
    checkCommands = [],
    web = false,
    restrictProjectFiles = false,
    browserTestSubmit,
    designKind,
    designDatabaseMetadata,
    functionalTestNode,
    offline = false,
    allowedBash = [],
  }: {
    checkCommands?: readonly string[] | undefined;
    web?: boolean | undefined;
    restrictProjectFiles?: boolean | undefined;
    browserTestSubmit?: BrowserTestSubmitTool | undefined;
    designKind?: DesignAttemptKind | undefined;
    designDatabaseMetadata?: boolean | undefined;
    functionalTestNode?: FunctionalTestNode | undefined;
    offline?: boolean | undefined;
    allowedBash?: readonly string[] | undefined;
  } = {},
): PermissionRule[] {
  if (functionalTestNode !== undefined) {
    return [
      { permission: '*', action: 'deny', pattern: '*' },
      ...WORKFLOW_SKILLS[FUNCTIONAL_TEST_WORKFLOW_KEY].map((pattern) => ({
        permission: 'skill',
        action: 'allow' as const,
        pattern,
      })),
      ...functionalTestTools(functionalTestNode).map((tool) => ({
        permission: `${MCP_TOOL_PREFIX}${tool}`,
        action: 'allow' as const,
        pattern: '*',
      })),
      ...(functionalTestNode === FUNCTIONAL_TEST_NODE.Author || functionalTestNode === FUNCTIONAL_TEST_NODE.Environment
        ? (['read', 'glob', 'grep'] as const).map((permission) => ({
            permission,
            action: 'allow' as const,
            pattern: '*',
          }))
        : []),
    ];
  }
  if (browserTestSubmit !== undefined) {
    return [
      { permission: '*', action: 'deny', pattern: '*' },
      { permission: 'skill', action: 'allow', pattern: SkillName.ImageAnalysis },
      { permission: 'skill', action: 'allow', pattern: SkillName.SubmitResult },
      ...[...BROWSER_TEST_TOOLS, browserTestSubmit].map((tool) => ({
        permission: `${MCP_TOOL_PREFIX}${tool}`,
        action: 'allow' as const,
        pattern: '*',
      })),
    ];
  }
  if (base === SessionAgent.DatabaseAnalyst) {
    return [
      ...Object.entries(DATABASE_ANALYST_PERMISSION).map(([permission, action]) => ({
        permission,
        action,
        pattern: '*',
      })),
      ...AGENT_SKILLS[SessionAgent.DatabaseAnalyst].map((pattern) => ({
        permission: 'skill',
        action: 'allow' as const,
        pattern,
      })),
    ];
  }
  if (base === SessionAgent.Designer) {
    const tools = designKind === undefined ? [] : designAttemptTools(designKind, designDatabaseMetadata);
    return [
      ...readonlyBashRules(),
      ...(tools.includes(McpToolName.DbDescribe)
        ? [{ permission: 'skill', action: 'allow' as const, pattern: SkillName.DbReadonly }]
        : []),
      ...tools.map((tool) => ({ permission: `${MCP_TOOL_PREFIX}${tool}`, action: 'allow' as const, pattern: '*' })),
    ];
  }
  if (base === SessionAgent.Delegate)
    return Object.entries(DELEGATE_PERMISSION).map(([permission, action]) => ({ permission, action, pattern: '*' }));
  if (base === SessionAgent.Executor) {
    return bashPolicy === BashPolicy.Auto
      ? [...BASH_PERMISSION_PRESETS[bashPolicy]]
      : readonlyBashRules([], allowedBash);
  }
  if (base === SessionAgent.Researcher) {
    const webRules = offline ? OFFLINE_WEB_RULES : WEB_RULES;
    const fileRules = restrictProjectFiles
      ? ['read', 'glob', 'grep', 'bash', MCP_TOOL_PREFIX + McpToolName.ReadOfficeFile].map((permission) => ({
          permission,
          action: 'deny' as const,
          pattern: '*',
        }))
      : readonlyBashRules();
    return [...fileRules, ...(web ? webRules : [])];
  }
  if (base === SessionAgent.SlidesWriter || base === SessionAgent.CodeReviewer)
    return readonlyBashRules([], allowedBash);
  return readonlyBashRules(checkCommands, allowedBash);
}
