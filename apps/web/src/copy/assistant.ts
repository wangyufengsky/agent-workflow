import {
  AssistantBrowserActivityKind,
  AssistantBrowserActivityOutcome,
  AssistantConfirmationStatus,
  AssistantToolName,
  AssistantTurnStatus,
  EntityKind,
  ExternalMcpStatus,
  InputRef,
  type OfficeLoss,
  type OfficeLossItem,
  OperationRisk,
  PermissionDecision,
  type Platform,
} from '@aw/shared';
import { MOD_KEY, UI_PLATFORM } from '../app/platform.ts';
import { formatDateTime } from './common.ts';

/** The system file manager differs by platform (17 §3.7). */
const REVEAL: Record<Platform, string> = {
  darwin: '在 Finder 中显示',
  win32: '在资源管理器中显示',
  linux: '在文件管理器中显示',
};

/** The app assistant (15 §6). */
const LOST: Record<OfficeLoss, (count: number) => string> = {
  charts: (n) => `${n} 个图表`,
  images: (n) => `${n} 张图片`,
  pivot_tables: (n) => `${n} 个透视表`,
  headers_footers: () => '页眉页脚',
  comments: () => '批注',
  formula_references: (n) => `公式引用（插入或删除行列后，${n} 个公式没有跟着调整，请检查）`,
};

export const ASSISTANT_COPY = {
  panel: '应用助手',
  messageUnavailable: '这条消息暂时无法显示。',
  earlierMessages: '加载更早的消息',
  historyUnavailable: '暂时无法显示这段对话的历史消息。',
  open: `打开助手（${MOD_KEY}J）`,
  shortcut: `${MOD_KEY}J`,
  close: '收起助手',
  untitled: '新对话',
  newConversation: '新对话',
  sessionProject: '会话项目',
  generalConversation: '通用对话',
  unboundConversation: '不关联项目',
  deletedProject: '项目已删除',
  conversations: '对话',
  switchConversation: '切换对话',
  deleteConversation: '删除这个对话',
  deleteConfirm: '删除后消息、确认记录和助手生成的文件都会删除。',
  greeting: '有什么可以帮你？',
  empty: '查信息、改设置、开任务、跨页面操作，用一句话告诉我就行。',
  suggestions: ['列出我的项目', '哪些事需要我处理', '明天几号', '最近有哪些任务失败了'],
  inputLabel: '发给助手的消息',
  inputPlaceholder: '问助手，或让它帮你做事…',
  sendHint: 'Enter 发送，Shift + Enter 换行',
  send: '发送',
  stop: '停止',
  thinking: '正在思考',
  toolFailed: '没有成功',
  toolStopped: '已中断',
  toolName: '工具',
  attachment: '助手生成的文件',
  /** The card of a file the assistant wrote (39 §8.2). */
  file: {
    kind: { docx: 'Word', xlsx: 'Excel' },
    preview: '预览',
    save: '另存为…',
    open: '打开',
    saved: (path: string) => `已保存到 ${path}`,
    /** What a file written from a source lacks of it (39 §7.2). */
    lost: (items: readonly OfficeLossItem[]) =>
      `没有保留原文件的${items.map(({ kind, count }) => LOST[kind](count)).join('、')}`,
  },
  /** The input's「+」menu (36 §4). */
  addMenu: '添加资料与上下文',
  context: {
    addSelection: '附上选中文字…',
    addTask: '附上任务详情',
    addNode: '附上步骤详情',
    title: '附上文字',
    text: '要附上的文字',
    hint: '只附上这里的文字。可以修改后添加；发送前还能查看和移除。',
    source: '来源：当前页面中选取或粘贴的文字',
    add: '添加到消息',
    cancel: '取消',
    selectionName: '选中文字.txt',
    taskName: '任务上下文.txt',
    nodeName: '步骤上下文.txt',
    tooLong: (limit: number) => `最多 ${limit.toLocaleString()} 字符，请缩短后再添加。`,
  },
  reveal: REVEAL[UI_PLATFORM],
  permissionTitle: '助手请求权限',
  permissionAllowOnce: '允许一次',
  permissionConversation: '本对话内允许',
  permissionReject: '拒绝',
  home: {
    title: '零散的事，交给应用助手',
    body: '查信息、改设置、跨页面操作都可以直接说；开发任务请用上面的表单。',
    open: '问助手',
    suggestionsLabel: '试试问助手',
  },
} as const;

export const ASSISTANT_USAGE_COPY = {
  label: '助手用量',
  current: '本轮',
  latest: '最近一轮',
  elapsed: '耗时（含等待）',
  unknownElapsed: '未知',
  stoppedByRestart: '后端重启中断',
  stoppedByRuntime: '运行时中断',
  status: {
    [AssistantTurnStatus.Running]: '进行中',
    [AssistantTurnStatus.Completed]: '已完成',
    [AssistantTurnStatus.Aborted]: '已停止',
    [AssistantTurnStatus.Failed]: '失败',
    [AssistantTurnStatus.Interrupted]: '已中断',
    [AssistantTurnStatus.TimedOut]: '超时已停止',
  },
  tokens: (input: number | null, output: number | null) =>
    input === null || output === null
      ? '用量未报告'
      : `输入 ${input.toLocaleString()} · 输出 ${output.toLocaleString()} tokens`,
  duration: (ms: number) => `${(ms / 1000).toFixed(1)} 秒`,
  limit: (ms: number) => `时限 ${ms / 60_000} 分钟（不含权限等待）`,
  total: (input: number | null, output: number | null, unknown: number) =>
    `会话累计已报告 ${input === null || output === null ? '—' : (input + output).toLocaleString()} tokens${unknown === 0 ? '' : ` · ${unknown} 轮用量未报告`}`,
  since: (at: number) => `自 ${formatDateTime(at)} 开始记录；更早的对话用量未知，不补算为零。`,
  recordedSince: (at: number) => `自 ${formatDateTime(at)} 起；此前未知`,
} as const;

/** opencode's own tools (12 §2), keyed by the name opencode reports. */
const NATIVE_TOOL: Readonly<Record<string, string>> = {
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  glob: '查找文件',
  grep: '搜索内容',
  list: '列出目录',
  bash: '运行命令',
  webfetch: '读取网页',
  websearch: '搜索网页',
  codesearch: '搜索代码',
  todowrite: '整理待办',
};

/** What each tool of the assistant does, as a verb phrase; operations use their titles (copy/operations.ts). */
export const TOOL_COPY = {
  app: {
    [AssistantToolName.DelegateWork]: '委派给子智能体',
    [AssistantToolName.GetCurrentTime]: '查看当前时间',
    [AssistantToolName.GetAppStatus]: '查看应用状态',
    [AssistantToolName.OpenPage]: '打开页面',
    [AssistantToolName.OpenForm]: '打开表单',
    [AssistantToolName.ListFiles]: '列出生成的文件',
    [AssistantToolName.RevealFile]: REVEAL[UI_PLATFORM],
    [AssistantToolName.InvestigateDatabase]: '调查数据库',
    [AssistantToolName.AnalyzeImage]: '请图像处理员读图',
    [AssistantToolName.ProcessDocument]: '请文档处理员处理文件',
    [AssistantToolName.ReadAttachment]: '读取附加的资料',
    [AssistantToolName.ReadSheet]: '读取表格',
    [AssistantToolName.QuerySheet]: '查询表格',
    [AssistantToolName.CreateDocx]: '生成 Word 文件',
    [AssistantToolName.CreateXlsx]: '生成 Excel 文件',
    [AssistantToolName.EditXlsx]: '修改 Excel 文件',
    [AssistantToolName.ReviseDocx]: '改写 Word 文件',
    [AssistantToolName.ReadBrowser]: '读取我的预览',
    [AssistantToolName.SuggestDevelopment]: '建议开发方式',
    [AssistantToolName.ShowChart]: '画图',
    [AssistantToolName.ShowFlowchart]: '画流程图',
    [AssistantToolName.ExportDeck]: '导出 PPT',
  } satisfies Record<AssistantToolName, string>,
  /** opencode's own tools (12 §2); the user's own MCP servers show as `external`. */
  native: NATIVE_TOOL,
  external: '使用外部工具',
} as const;

export const CONFIRMATION_COPY = {
  process: '查看执行过程',
  permissionRecord: '查看历史授权请求',
  permissionUnknown: '历史结果未知',
  permissionDecision: {
    [PermissionDecision.Once]: '已允许本次操作',
    [PermissionDecision.Always]: '已允许当前会话',
    [PermissionDecision.Reject]: '已拒绝操作',
  } satisfies Record<PermissionDecision, string>,
  automaticDecision: (decision: string) => `自动处理（${decision}）`,
  cancelled: '已取消，本次操作没有执行。',
  retry: '请核对参数和权限后，重新告诉助手要做什么。',
  title: '需要你确认',
  confirm: '确认',
  confirmAlways: '确认并总是允许',
  cancel: '取消',
  input: '参数',
  running: '正在执行…',
  unknown: '执行结果未知。请先核对相关记录，避免重复操作。',
  created: '已创建，未收到完整回执。',
  unavailable: '已记录创建结果，当前无法找到对应内容。',
  locate: {
    task: '查看已创建的任务',
    deck: '查看已创建的 PPT',
    knowledge_conversation: '查看已创建的问答',
    delegation: '查看已发起的委派',
  },
  yes: '是',
  no: '否',
  done: '已执行',
  failed: '执行失败',
  status: {
    [AssistantConfirmationStatus.Pending]: '等待确认',
    [AssistantConfirmationStatus.Confirmed]: '已确认',
    [AssistantConfirmationStatus.Cancelled]: '已取消',
  } satisfies Record<AssistantConfirmationStatus, string>,
  impact: {
    [OperationRisk.Read]: '',
    [OperationRisk.Write]: '会修改应用中的数据。可以选「总是允许」，以后同类操作不再询问（可在设置中撤销）。',
    [OperationRisk.Critical]: '这项操作影响较大，本次确认仅对这次调用有效。',
  } satisfies Record<OperationRisk, string>,
  requirementsLoading: '正在读取原验收条件…',
  requirementsStale: '验收清单已变化或原版本不可用，无法比较；提交时会被拒绝，请重新读取后再操作。',
  requirementsScope: '仅修改本任务的验收清单，并重新核验已有成果。',
  requirementsUnchanged: '验收条件没有变化。',
  requirementsBefore: '原条件：',
  requirementsAfter: '新条件：',
  requirementExpected: (value: string) => `预期：${value}`,
  checkTaskOnly: '仅修改本任务中未完成步骤的检查命令，并重新检查已有成果。',
  checkWithProject: '同时修改项目默认检查命令，并重新检查本任务的已有成果。',
  diffStat: (files: number, additions: number, deletions: number) =>
    `将合并的改动：${files} 个文件，+${additions} −${deletions}`,
} as const;

export const ASSISTANT_SETTINGS_COPY = {
  title: '助手',
  alwaysAllow: '总是允许的操作',
  alwaysAllowHint:
    '在「始终询问」下，助手会直接执行这里记住的操作。合并、取消、删除等关键操作仅可逐次批准或使用「完全访问」。',
  none: '还没有总是允许的操作。在助手的确认卡片上选「确认并总是允许」即可加入。',
  revoke: '撤销',
  externalMcp: '你自己的 MCP 工具',
  externalMcpHint: '助手、普通开发节点和项目设计会话可按 OpenCode 权限设置调用这些 MCP 服务器。',
  externalMcpNone: '还没有添加。',
  externalMcpStatus: {
    [ExternalMcpStatus.Connected]: '已连接',
    [ExternalMcpStatus.Disabled]: '已停用',
    [ExternalMcpStatus.Failed]: '连接失败',
    [ExternalMcpStatus.NeedsAuth]: '需要登录授权',
    [ExternalMcpStatus.NeedsClientRegistration]: '需要注册客户端',
  } satisfies Record<ExternalMcpStatus, string>,
  externalMcpHowTo:
    '怎样添加：在 ~/.config/opencode/opencode.json 的 mcp 里加上服务器，然后在「运行环境」页重启 opencode。',
  externalMcpDocs: 'opencode 的 MCP 说明',
} as const;

/** Navigation cards of the objects the assistant's calls produced (D66). */
export const ENTITY_COPY = {
  handle: '去处理',
  task: '开发任务',
  delegationState: (state: string, count: number) => `${count} 项${state}`,
  kind: {
    [EntityKind.Task]: '任务',
    [EntityKind.Project]: '项目',
    [EntityKind.Workflow]: '流程',
    [EntityKind.Role]: '角色',
    [EntityKind.DbConnection]: '数据库连接',
    [EntityKind.KnowledgeConversation]: '知识问答对话',
    [EntityKind.Batch]: '批量任务',
    [EntityKind.Deck]: 'PPT',
    [EntityKind.Design]: '项目设计',
    [EntityKind.GitReview]: 'Git 审查',
    [EntityKind.Schedule]: '定时任务',
    [EntityKind.Initiative]: '需求计划',
  } satisfies Record<EntityKind, string>,
  open: '打开',
  deleted: '已删除',
} as const;

/** Labels of input fields that name an object, by what they name (`OperationContract.refs`, 15 §4). */
export const INPUT_REF_LABEL = {
  ...ENTITY_COPY.kind,
  [InputRef.InboxItem]: '待处理条目',
  [InputRef.Node]: '步骤',
  [InputRef.Attempt]: 'AI 会话',
  [InputRef.Attachment]: '资料',
} satisfies Record<InputRef, string>;

export const MEMORY_COPY = {
  title: '助手记忆',
  subtitle: '查看助手跨对话使用的个人偏好和项目约定。',
  add: '新增记忆',
  edit: '修改记忆',
  remove: '删除记忆',
  removePrompt: '删除后，助手在后续对话中将停止重新引用这条记忆。已经写进旧对话的文字仍可回看。',
  scope: '适用范围',
  personal: '个人',
  project: '项目',
  categories: { all: '全部记忆', personal: '个人偏好', project: '项目记忆' },
  allProjects: '全部项目',
  filterProject: '按项目筛选',
  search: '搜索记忆',
  classification: '记忆分类',
  list: '记忆列表',
  name: '记忆',
  details: '记忆详情',
  content: '记忆正文',
  applicability: '适用与来源',
  usedIn: '适用对话',
  everywhere: '所有助手对话',
  projectChat: (name: string) => `${name}的助手对话`,
  savedVia: '保存方式',
  fromAssistant: '通过助手对话保存',
  source: '来源对话',
  openSource: '查看原始对话',
  missingSource: '无可用来源对话',
  updatedAt: '更新时间',
  lastUpdated: '最后更新',
  newestFirst: '按更新时间从新到旧排序',
  oldestFirst: '按更新时间从旧到新排序',
  resultCount: (count: number) => `显示 ${count} 条记忆`,
  empty: '没有记忆。可以在这里添加，或对助手说「记住……」。',
  noMatches: '没有找到匹配的记忆。',
  approval: '确认后保存，适用范围内的后续对话可以使用这条记忆。',
  local: '存储在本机',
} as const;

export const ASSISTANT_BROWSER_COPY = {
  preview: '任务预览',
  closePreview: '关闭预览',
  previewUnavailable: '任务工作区就绪后可打开预览。',
  enable: '让助手操作',
  stop: '停止操作',
  active: '助手正在控制',
  manual: '你正在控制',
  take: '接管页签',
  giveBack: '交回助手',
  history: '操作记录',
  empty: '这段对话还没有网页操作记录。',
  enableHelp: '允许助手连续筛选和查看当前页签。提交、发送和删除按对话权限审批。启用时会重新加载当前页。',
  takeHelp: '暂停助手看页和操作。交回后仍使用当前页签和原授权。',
  kinds: {
    [AssistantBrowserActivityKind.Click]: '点击',
    [AssistantBrowserActivityKind.Type]: '填写字段',
    [AssistantBrowserActivityKind.Select]: '选择选项',
    [AssistantBrowserActivityKind.Press]: '按键',
    [AssistantBrowserActivityKind.Take]: '你接管了页签',
    [AssistantBrowserActivityKind.Return]: '你把页签交回助手',
  },
  outcomes: {
    [AssistantBrowserActivityOutcome.Done]: '已执行',
    [AssistantBrowserActivityOutcome.Confirmation]: '已请求授权',
    [AssistantBrowserActivityOutcome.Blocked]: '请求被拦截',
    [AssistantBrowserActivityOutcome.Failed]: '执行失败',
  },
  confirmation: '只授权执行本次操作。接管页签、切换对话或更改表单后，需要重新发起。',
  noWrite: '本次不授权 HTTP 写请求',
} as const;
