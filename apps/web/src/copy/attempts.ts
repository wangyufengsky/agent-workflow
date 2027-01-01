import { AttemptKind, AttemptStatus, McpToolName, SKILL_PERMISSION, TranscriptSystemEvent } from '@aw/shared';
import type { StreamAction, ToolAction } from '../features/stream/stream-items.ts';

export const permissionLabel = (permission: string) =>
  permission === SKILL_PERMISSION ? '运行 Skill 脚本' : permission;
export const ATTEMPT_STATUS_LABEL: Record<AttemptStatus, string> = {
  [AttemptStatus.Queued]: '排队中',
  [AttemptStatus.Starting]: '启动中',
  [AttemptStatus.Running]: '进行中',
  [AttemptStatus.Succeeded]: '已提交结果',
  [AttemptStatus.Failed]: '失败',
  [AttemptStatus.Aborted]: '已中止',
  [AttemptStatus.Interrupted]: '已中断',
};

export const ATTEMPT_KIND_LABEL: Record<AttemptKind, string> = {
  [AttemptKind.Plan]: '规划',
  [AttemptKind.Execute]: '执行',
  [AttemptKind.Review]: '评审',
  [AttemptKind.Research]: '知识研究',
  [AttemptKind.DeckOutline]: 'PPT 大纲',
  [AttemptKind.DeckSlides]: 'PPT 页面',
  [AttemptKind.DesignOutline]: '项目设计大纲',
  [AttemptKind.DesignGenerate]: '项目设计生成',
  [AttemptKind.DesignRevise]: '项目设计重写',
  [AttemptKind.DesignReview]: '项目设计复审',
  [AttemptKind.GitReview]: 'Git 审查',
  [AttemptKind.TeamAnalysis]: '成员分析',
  [AttemptKind.Breakdown]: '需求拆解',
  [AttemptKind.Delegation]: '只读委派',
  [AttemptKind.CommitMessage]: '草拟提交信息',
};

export const TRANSCRIPT_SYSTEM_LABEL: Record<TranscriptSystemEvent, string> = {
  [TranscriptSystemEvent.AttemptStarted]: '会话开始',
  [TranscriptSystemEvent.Nudged]: 'AI 停下但没有提交结果，已提醒它提交',
  [TranscriptSystemEvent.Retrying]: '模型请求失败，opencode 稍后重试',
  [TranscriptSystemEvent.ContextOverflow]: '上下文超出模型上限，正在尝试压缩',
  [TranscriptSystemEvent.ContextResplit]: '上下文管理员收到的内容过长，正在缩小当前批次',
  [TranscriptSystemEvent.ContextNative]: 'AW 压缩失败，正在原会话中使用 OpenCode 压缩',
  [TranscriptSystemEvent.ContextRecovered]: 'OpenCode 已在原会话中完成压缩',
  [TranscriptSystemEvent.ContextFailed]: 'OpenCode 压缩失败',
  [TranscriptSystemEvent.ModelStalled]: '模型几分钟没有返回任何内容，这次输出已中断（常见于一次写入很长的内容）',
  [TranscriptSystemEvent.ResultSubmitted]: 'AI 已提交结果',
  [TranscriptSystemEvent.SessionStartCommandFailed]: '会话开始命令执行失败，开发任务继续',
  [TranscriptSystemEvent.SessionEndCommandFailed]: '会话结束命令执行失败，请检查 OpenCode 的命令和插件配置',
  [TranscriptSystemEvent.AwaitingInput]: '等待你回答问题或授权',
  [TranscriptSystemEvent.TimedOut]: '超过时限，已中止会话',
  [TranscriptSystemEvent.Aborted]: '已中止会话',
  [TranscriptSystemEvent.RuntimeLost]: 'opencode 已退出，会话中断',
  [TranscriptSystemEvent.SessionMessage]: '会话消息',
  [TranscriptSystemEvent.SessionWaitCancelled]: '收到新消息，已取消等待',
  [TranscriptSystemEvent.SkillLoaded]: '已加载 Skill',
  [TranscriptSystemEvent.PermissionReview]: '权限审批',
  [TranscriptSystemEvent.AssistantIsolated]: '对话将使用独立文件目录，聊天记录保留，最近文字作为参考恢复',
};

export const ATTEMPT_COPY = {
  toolScope: '本节点的工具范围',
  nodeScope: '使用本节点的工作目录、角色和模型，不继承开发对话的工具开关。实际调用及回执见下方记录。',
  defaultModel: 'opencode 默认',
  /** Waiting for a model slot (D186); 1 = next. */
  queued: (position: number) =>
    position === 1 ? '排队中：同时使用模型的会话已满，下一个就轮到' : `排队中：前面还有 ${position - 1} 个`,
  modelSlots: (inUse: number, limit: number, queued: number) =>
    `使用模型的会话 ${inUse} / ${limit}${queued > 0 ? ` · 排队 ${queued}` : ''}`,
  tokenUsage: (input: number, output: number) => `输入 ${input} · 输出 ${output} tokens`,
  abort: '中止',
  permission: (permission: string, patterns: string) => `请求权限：${permissionLabel(permission)} ${patterns}`,
} as const;

export const DEBUG_COPY = {
  title: '调试：发起一次执行尝试',
  hint: '仅开发构建可见。在指定的 Git 目录里直接运行一次执行会话，不创建任务；AI 提交结果即结束。',
  directory: 'Git 目录',
  directoryPlaceholder: '/Users/me/projects/demo',
  requirement: '要求',
  requirementPlaceholder: '例如：在 README 末尾加一行说明',
  model: '模型（可选）',
  modelPlaceholder: 'provider/model，留空使用设置或 opencode 默认',
  start: '开始',
} as const;

/** Our execution MCP tools as the process summary names them (14 §3.4). */
const APP_TOOL_LABEL: Record<McpToolName, string> = {
  [McpToolName.GetSubmissionGuide]: '查询提交指引',
  [McpToolName.GetTaskContext]: '读取任务背景',
  [McpToolName.UserSkill]: '使用我的 Skill',
  [McpToolName.Recall]: '回查工具输出',
  [McpToolName.GetNodeOutput]: '读取前面步骤的产出',
  [McpToolName.GetTaskDiff]: '查看任务的改动',
  [McpToolName.DelegateReadonly]: '发起只读委派',
  [McpToolName.InspectDelegation]: '读取委派代码快照',
  [McpToolName.SubmitDelegation]: '提交只读委派结果',
  [McpToolName.ReadAttachment]: '读取附加的资料',
  [McpToolName.ReadSheet]: '读取表格',
  [McpToolName.QuerySheet]: '查询表格',
  [McpToolName.ReadTaskArtifact]: '读取任务产物',
  [McpToolName.WriteTaskText]: '发布文本产物',
  [McpToolName.WriteTaskDocx]: '发布 Word 产物',
  [McpToolName.WriteTaskXlsx]: '发布 Excel 产物',
  [McpToolName.EditTaskXlsx]: '修改 Excel 产物',
  [McpToolName.RunExcelScript]: '运行 Excel 脚本',
  [McpToolName.ReadOfficeFile]: '读取 Word / Excel 文件',
  [McpToolName.SubmitPlan]: '提交计划',
  [McpToolName.SubmitResult]: '提交结果',
  [McpToolName.BrowserSubmitReport]: '提交浏览器测试报告',
  [McpToolName.SubmitReview]: '提交评审意见',
  [McpToolName.AskUser]: '向你提问',
  [McpToolName.ReportProgress]: '进展',
  [McpToolName.DbListConnections]: '查看可用的数据库',
  [McpToolName.DbDescribe]: '查看表结构',
  [McpToolName.InvestigateDatabase]: '调查数据库',
  [McpToolName.DbQuery]: '查询数据库',
  [McpToolName.SubmitAnswer]: '提交回答',
  [McpToolName.SubmitOutline]: '提交大纲',
  [McpToolName.SubmitSlide]: '提交一页',
  [McpToolName.ListDesignFiles]: '查找设计文件',
  [McpToolName.SearchDesigns]: '搜索项目设计',
  [McpToolName.ReadDesignSection]: '读取设计章节',
  [McpToolName.SubmitDesignOutline]: '提交设计大纲',
  [McpToolName.SubmitDesignSection]: '提交设计章节',
  [McpToolName.SubmitDesignReview]: '提交设计复审',
  [McpToolName.SubmitFindings]: '提交审查问题',
  [McpToolName.SubmitMemberAnalysis]: '提交成员分析',
  [McpToolName.SubmitBreakdown]: '提交需求拆解',
  [McpToolName.SubmitCommitMessage]: '提交草拟的提交信息',
  [McpToolName.BrowserOpen]: '打开页面',
  [McpToolName.BrowserSnapshot]: '读取页面',
  [McpToolName.BrowserClick]: '点击',
  [McpToolName.BrowserType]: '输入',
  [McpToolName.BrowserSelect]: '选择',
  [McpToolName.BrowserPress]: '按键',
  [McpToolName.BrowserWaitFor]: '等待页面',
  [McpToolName.BrowserInspect]: '查看元素',
  [McpToolName.BrowserLogs]: '查看控制台',
  [McpToolName.BrowserViewport]: '切换尺寸',
  [McpToolName.AnalyzeImage]: '图像处理员',
  [McpToolName.ProcessDocument]: '文档处理员',
  [McpToolName.TestCaseSave]: '保存功能测试用例',
  [McpToolName.TestCaseRun]: '执行功能测试用例',
  [McpToolName.TestCaseRevise]: '修订功能测试用例',
  [McpToolName.TestRunRead]: '读取功能测试实况',
  [McpToolName.TestIdeConfigurations]: '读取 IDEA 启动配置',
  [McpToolName.TestEnvironmentPrepare]: '准备功能测试环境',
  [McpToolName.TestReportSubmit]: '发布功能测试报告',
  [McpToolName.BrowserScreenshot]: '截图',
};

/** One tool call in the user's words, as a verb and what it works on:「编辑」「src/a.ts」. */
export function toolActionText(action: ToolAction): { verb: string; subject: string } {
  switch (action.kind) {
    case 'edit':
      return { verb: '编辑', subject: action.path };
    case 'write':
      return { verb: '写入', subject: action.path };
    case 'read':
      return { verb: '查看', subject: action.path };
    case 'run':
      return { verb: '运行', subject: action.command };
    case 'search':
      return { verb: '搜索', subject: action.query };
    case 'fetch':
      return { verb: '打开网页', subject: action.url };
    case 'todo':
      return { verb: '整理待办', subject: '' };
    case 'app':
      return { verb: APP_TOOL_LABEL[action.name], subject: action.detail ?? '' };
    case 'other':
      return { verb: '使用工具', subject: action.tool };
  }
}

/** The lines a call added and removed, when it edits a file:「+12 −3」. */
export function toolActionDelta(action: ToolAction): { added: number; removed: number } | undefined {
  if (action.kind === 'edit') return { added: action.added, removed: action.removed };
  if (action.kind === 'write') return { added: action.lines, removed: 0 };
  return undefined;
}

/** One tool call as one line:「编辑 src/a.ts +12 −3」「运行 pnpm test」. */
export function toolActionLabel(action: ToolAction): string {
  const { verb, subject } = toolActionText(action);
  const delta = toolActionDelta(action);
  return [verb, subject, delta === undefined ? '' : `+${delta.added} −${delta.removed}`]
    .filter((p) => p !== '')
    .join(' ');
}

const GROUP_PARTS: [ToolAction['kind'][], (n: number) => string][] = [
  [['read'], (n) => `查看 ${n} 个文件`],
  [['search', 'fetch'], (n) => `搜索 ${n} 次`],
  [['edit', 'write'], (n) => `编辑 ${n} 个文件`],
  [['run'], (n) => `运行 ${n} 条命令`],
  [['app', 'todo', 'other'], (n) => `${n} 个其他动作`],
];

/** A folded run of calls:「查看 3 个文件 · 搜索 2 次 · 1 个失败」. */
export function actionGroupSummary(actions: readonly StreamAction[]): string {
  const parts = GROUP_PARTS.flatMap(([kinds, label]) => {
    const n = actions.filter((a) => kinds.includes(a.action.kind)).length;
    return n === 0 ? [] : [label(n)];
  });
  const failed = actions.filter((a) => a.state === 'failed').length;
  return [...parts, ...(failed === 0 ? [] : [`${failed} 个失败`])].join(' · ');
}

export const STREAM_COPY = {
  lastActivity: (time: string) => `最近活动 ${time}`,
  processTitle: '执行过程',
  reviewTitle: '评审过程',
  researchTitle: '研究过程',
  attemptTitle: (kind: AttemptKind, seq: number) => `${ATTEMPT_KIND_LABEL[kind]} #${seq}`,
  empty: 'AI 还没有开始。',
  /** A notice and what it comes with, e.g. why opencode retries (D163). */
  noticeDetail: (label: string, detail: string) => `${label}：${detail}`,
  summary: (status: string, thoughts: number, actions: number, duration: string) =>
    [status, thoughts === 0 ? '' : `思考 ${thoughts} 段`, `${actions} 个动作`, `用时 ${duration}`]
      .filter((p) => p !== '')
      .join(' · '),
  duration: (ms: number) => {
    const s = Math.max(1, Math.round(ms / 1000));
    return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
  },
  detailed: (model: string, tokens: string | null, nudges: number) =>
    [model, tokens ?? '', `提醒 ${nudges} 次`].filter((p) => p !== '').join(' · '),
  thinking: '正在思考',
  thought: (seconds: number) =>
    seconds < 60
      ? `思考了 ${seconds} 秒`
      : `思考了 ${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`,
  thinkingDone: '思考',
  prompt: '发给 AI 的消息',
  more: '展开全部',
  less: '收起',
  latest: '回到最新',
  unseen: (n: number) => `${n} 条新内容`,
  toggle: (title: string) => `展开或收起${title}`,
  progress: 'AI 汇报：',
  wait: (permission: string, patterns: string) => `等待你允许：${permissionLabel(permission)} ${patterns}`,
  goHandle: '去处理',
  state: { running: '进行中', ok: '成功', failed: '失败', stopped: '已中断' } satisfies Record<
    StreamAction['state'],
    string
  >,
  failedNote: '失败',
  frame: '画面',
  toolName: '内部工具名',
  input: '输入',
  output: '输出',
} as const;
