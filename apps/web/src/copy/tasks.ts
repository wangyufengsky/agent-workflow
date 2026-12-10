import {
  CheckUnrunnableReason,
  ErrorCode,
  InboxKind,
  NodeStatus,
  PageCheckUnrunnable,
  TaskDisplayGroup,
} from '@aw/shared';

export const TASK_DISPLAY_LABEL: Record<TaskDisplayGroup, string> = {
  [TaskDisplayGroup.Preparing]: '准备中',
  [TaskDisplayGroup.PlanReview]: '待确认计划',
  [TaskDisplayGroup.Running]: '执行中',
  [TaskDisplayGroup.Paused]: '已暂停',
  [TaskDisplayGroup.NeedsAttention]: '需要你处理',
  [TaskDisplayGroup.FrontendReview]: '待查看页面',
  [TaskDisplayGroup.ArtifactReview]: '待查看产物',
  [TaskDisplayGroup.Review]: '待合并',
  [TaskDisplayGroup.Merging]: '合并中',
  [TaskDisplayGroup.Completed]: '已完成',
  [TaskDisplayGroup.Failed]: '失败',
  [TaskDisplayGroup.Cancelled]: '已取消',
};

export const NODE_STATUS_LABEL: Record<NodeStatus, string> = {
  [NodeStatus.Pending]: '等待中',
  [NodeStatus.Ready]: '即将开始',
  [NodeStatus.Running]: '进行中',
  [NodeStatus.WaitingInput]: '等你回答',
  [NodeStatus.Verifying]: '检查中',
  [NodeStatus.AwaitingAcceptance]: '等你验收',
  [NodeStatus.Done]: '已完成',
  [NodeStatus.Failed]: '失败',
  [NodeStatus.Skipped]: '已跳过',
  [NodeStatus.Cancelled]: '已取消',
};

export const COMPARISON_COPY = {
  newSystem: '新系统',
  oldSystem: '老系统',
  newRef: '新系统版本',
  oldRef: '老系统版本',
  refHint: (branch: string) => `分支、标签或提交，默认 ${branch}`,
  needsOldSystem: '先选择老系统项目',
} as const;

export const PERFORMANCE_COPY = {
  attachmentSource: '本次将根据已上传的附件诊断。',
  commandSource: (command: string) => `本次将运行一次压测命令：${command}`,
  missingSource: '请添加诊断附件，或在项目设置中配置压测命令。',
  causes: '候选原因',
  evidence: '支持证据',
  alternatives: '替代解释',
  additionalData: '需要补采的数据',
  experiments: '建议实验',
  noCandidates: '现有资料不足以确认候选原因。',
} as const;

export const HOME_TASK_COPY = {
  project: '项目',
  workflow: '流程',
  requirement: '需求',
  requirementPlaceholder: '描述你的需求……（支持粘贴长文本）',
  confirmPlan: '运行前让我确认计划',
  start: '开始',
  needsRequirement: '先描述需求',
  needsWorkflow: '先选择项目和流程',
  /** After the platform's modifier key (`MOD_KEY`). */
  startShortcut: '↵',
  noProjectTitle: '先添加一个项目',
  noProjectBody: '选择一个本地 Git 仓库，AI 会在独立的分支和工作区里完成任务。',
  addProject: '添加项目',
  attention: (n: number) => `需要你处理（${n}）`,
  viewAll: '查看全部',
  inProgress: '进行中',
  toMerge: '待合并',
  noneInProgress: '还没有任务。选一个流程写下需求，或者直接告诉助手，AI 会在独立工作区里完成它。',
  moreOptions: '更多选项',
  taskInfo: '任务信息',
  executionConfirmation: '执行确认',
  title: '标题',
  titlePlaceholder: '默认取需求的第一行',
  baseBranch: '基于分支',
  defaultBranch: (name: string) => `项目默认分支（${name}）`,
  acceptEachNode: '每个步骤由我验收',
  askOnUncertainty: '不确定时停下来问我',
  saveDraft: '保存草稿',
} as const;

export const TASKS_COPY = {
  title: '任务',
  lede: '所有任务按最近更新排列。',
  allProjects: '全部项目',
  allStates: '全部状态',
  archivedFilter: '已归档',
  archiveFinished: '归档已结束的任务',
  archiveFinishedTitle: '归档已结束的任务？',
  archiveFinishedBody: (project: string | null) =>
    `${project === null ? '全部项目' : `项目「${project}」`}里已完成、已取消的任务都会从列表里收起，随时可以在「已归档」里取消归档。`,
  archiveFinishedConfirm: '归档',
  archivedCount: (n: number) => (n === 0 ? '没有需要归档的任务' : `已归档 ${n} 个任务`),
  emptyArchived: '没有已归档的任务',
  columns: { title: '标题', project: '项目', workflow: '流程', status: '状态', updated: '更新时间' },
  empty: '还没有任务',
  emptyBody: '在主页描述需求即可开始第一个任务。',
} as const;

/** A small badge beside a task's state (D219). */
export const TASK_ARCHIVED_LABEL = '已归档';

export const TASK_COPY = {
  back: '← 任务',
  meta: (key: string, project: string, workflow: string) => `${key} · ${project} · ${workflow}`,
  doing: '正在：',
  // 执行中的进度与耗时（D118）
  stepsDone: (done: number, total: number) => `已完成 ${done} / ${total} 步`,
  elapsed: (ms: number) => {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return '刚开始';
    return minutes < 60 ? `已用 ${minutes} 分钟` : `已用 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  },
  sideCurrent: '当前步骤',
  showDetails: '显示详细信息',
  startDraft: '开始',
  draft: '草稿：还没有开始，开始后会建立独立工作区。',
  hideDetails: '隐藏详细信息',
  pause: '暂停',
  paused: '任务已暂停：进行中的步骤会做完，不会开始新的步骤',
  resume: '继续执行',
  resumed: '已继续执行',
  // 编辑计划（专业）
  editPlan: '编辑计划',
  saveEdits: '保存修改',
  cancelEdits: '放弃修改',
  planSaved: (v: number) => `已保存为第 ${v} 版`,
  adjustPlan: '调整计划',
  adjustHint: '只能修改还没开始的步骤；保存后确认调整才会生效，任务继续保持暂停。',
  draftPending: (v: number) => `有未确认的调整（第 ${v} 版）`,
  confirmAdjust: '确认调整',
  adjusted: '计划已调整',
  resumeDiscards: '继续执行会放弃未确认的调整。',
  cancel: '取消任务',
  cancelTitle: '取消这个任务？',
  cancelBody: 'AI 会话会被中止，独立工作区和分支会被删除，已经完成的改动不会保留。',
  cancelConfirm: '取消任务',
  cancelled: '任务已取消',
  // 归档与删除（42）
  archive: '归档',
  archived: '任务已归档',
  unarchive: '取消归档',
  unarchived: '已取消归档',
  archivedOn: (date: string) => `已归档 · ${date}`,
  delete: '删除任务',
  deleteTitle: '删除这个任务？',
  deleteBody:
    '任务的步骤、会话记录、附件都会删除，「质量与用量」里也不再统计它，删除后无法恢复。任务的分支、提交和 PR 不受影响。',
  deleteConfirm: '删除任务',
  deleted: '任务已删除',
  // 准备中 / 规划中
  stagePreparing: '建立独立工作区',
  stagePlanning: 'AI 正在阅读代码并规划',
  stageWaiting: '等待开始',
  planningNow: '当前进展',
  lastAction: '最近的操作',
  // 待确认计划
  savePlanTemplate: '存为流程模板',
  planTitle: 'AI 的计划',
  planVersion: (v: number) => `第 ${v} 版`,
  assumptions: '假设',
  planSteps: (n: number) => `步骤（${n}）`,
  confirmPlan: '确认并开始',
  replan: '按意见重新规划',
  replanPlaceholder: '告诉 AI 计划要怎么改……',
  replanSend: '发送意见',
  planConfirmed: '计划已确认',
  // 失败
  failedTitle: '任务没有完成',
  failedPhase: { preparing: '准备工作区时', planning: '规划时', running: '执行步骤时', merging: '合并时' },
  failedStep: (title: string) => `执行步骤「${title}」时多次尝试仍没有完成。`,
  failedCheck: (title: string, command: string) => `步骤「${title}」多次尝试后，检查 \`${command}\` 仍没有通过。`,
  retry: '重试',
  retried: '已重新开始',
  // 失败的原因与出口（D118）
  lastCommand: (command: string, exitCode: number | null, timedOut: boolean) =>
    `最后一次运行 \`${command}\` ${timedOut ? '超时了' : `退出码为 ${exitCode}`}，输出的最后几行：`,
  lastReview: '最后一次 AI 评审没有通过：',
  lastPage: '最后一次页面体检没有通过：',
  lastAttempt: (aborted: boolean, code: string | undefined) => {
    if (aborted) return 'AI 最后一次的尝试被中止了。';
    switch (code) {
      case ErrorCode.AttemptNoResult:
        return 'AI 最后一次没有提交结果就停下了。';
      case ErrorCode.AttemptTimeout:
        return 'AI 最后一次超时了。';
      case ErrorCode.AttemptSessionError:
        return 'AI 最后一次的会话出错了，模型服务返回：';
      default:
        return 'AI 最后一次没有完成这一步。';
    }
  },
  fullOutput: '展开全部输出',
  tailOutput: '只看最后几行',
  keptSteps: (n: number) => `已完成的 ${n} 个步骤会保留，重试从这一步继续。`,
  retryWithNote: '带上说明重试…',
  retryNoteTitle: '带上说明重试',
  retryNoteBody: '这句说明会随这一步的下一次尝试一起交给 AI，例如「测试前要先启动本地数据库」。',
  retryNoteField: '给 AI 的说明',
  retryNotePlaceholder: '告诉 AI 这次要注意什么……',
  viewStepProcess: '查看这一步的过程',
  // 检查命令无法运行（D116）
  unrunnable: (step: string, command: string, program: string, reason: CheckUnrunnableReason) =>
    `步骤「${step}」的检查命令 \`${command}\` ${
      reason === CheckUnrunnableReason.NotFound
        ? `在应用环境里找不到程序 \`${program}\``
        : `里的程序 \`${program}\` 没有执行权限`
    }。这不是 AI 的问题：代码没有被判为不通过，AI 也没有重做。`,
  recheck: '重新检查',
  rechecked: '正在重新检查',
  pageUnrunnable: (step: string, reason: PageCheckUnrunnable) =>
    `步骤「${step}」的页面体检没法运行：${
      reason === PageCheckUnrunnable.PreviewNeverStarted
        ? '页面预览在这个任务的工作区里一直没有启动起来'
        : '项目的页面预览设置已删除'
    }。这不是 AI 的问题：代码没有被判为不通过，AI 也没有重做。`,
  pageUnrunnableLog: '预览日志末尾',
  editPreview: '修改页面预览设置',
  skipPageCheckBody: '跳过后，这个任务之后的步骤都不再做页面体检，结果标为「未验证」。合并前请自己打开页面确认。',
  editCheck: '修改检查命令…',
  editRequirementsAndReverify: '修改条件并重新核验',
  editCheckTitle: '修改检查命令',
  editCheckBody: '这个任务里还没完成的步骤都改用新命令，然后用 AI 已经交的结果重新检查。',
  editCheckField: '检查命令',
  editCheckProject: '同时设为项目的检查命令',
  editCheckSave: '保存并重新检查',
  skipCheck: '跳过这项检查…',
  skipCheckTitle: '跳过这项检查',
  skipCheckBody: (command: string) =>
    `跳过后，这个任务之后的步骤都不再运行 \`${command}\`，结果标为「未验证」。合并前请自己确认代码能通过检查。`,
  skipCheckConfirm: '跳过并继续',
  checkSkipped: '已跳过这项检查',
  // 结果卡
  autoIdeaCheck: '自动验收 · IDEA 检查',
  autoFallbackCheck: '自动验收 · 回退命令',
  autoNoCheck: '未找到可运行的自动验收检查',
  autoNoChecks: (count: number) => `${count} 项自动验收未找到可运行的检查`,
  checkEvidenceHeading: '检查与证据',
  checkEvidenceOld: '旧结果未保存此检查的证据，请查看步骤或重新核验。',
  checkEvidenceView: '查看证据',
  checkEvidenceClose: '收起证据',
  checkEvidenceLoading: '正在读取证据…',
  checkEvidenceUnavailable: '证据不可用或结果已更新，请重新打开任务。',
  checkEvidenceCommit: (sha: string) => ` · 提交 ${sha.slice(0, 12)}`,
  resultHeadline: (steps: number, files: number, add: number, del: number) =>
    `已完成 ${steps} 个步骤 · 改动 ${files} 个文件 +${add} −${del}`,
  checksPassed: '检查全部通过',
  checksFailed: (n: number) => `${n} 项检查未通过`,
  checksSkipped: (n: number, checks: readonly string[]) => `有 ${n} 项检查没有运行：${checks.join('、')}（已跳过）`,
  prUnverified: (checks: readonly string[]) => `未验证：应用环境无法运行检查 ${checks.join('、')}，已跳过。`,
  noChecks: '没有自动检查',
  summary: '摘要',
  changedFiles: '改动文件',
  report: '审查报告',
  resultPending: '正在汇总结果…',
  canvasToggle: '查看步骤',
  viewAcceptanceResult: '查看验收结果',
  // 侧栏
  sideAttention: '需要你处理',
  sideNode: '步骤',
  sideNodeEmpty: '点击画布中的步骤查看摘要。',
  viewNode: '查看详情',
  viewNodePage: '完整详情',
  attempts: (n: number) => `尝试 ${n} 次`,
  skip: '跳过',
  skipped: '已跳过这个步骤',
  retryNode: '重跑',
  retriedNode: '已重新开始这个步骤',
  abort: '中止',
  aborted: '已中止这次尝试',
} as const;

export const NODE_COPY = {
  output: '产出',
  changes: '改动',
  changesOf: (step: string) => `改动 · ${step}`,
  process: '过程',
  summary: '摘要',
  assumptions: '假设',
  notes: '注意事项',
  handoff: '交接给下游',
  handoffFacts: '已确认的事实',
  handoffDecisions: '决策与约束',
  handoffQuestions: '待确认事项',
  checks: '检查',
  checkPassed: '通过',
  checkFailed: '未通过',
  skippedCommandOutput: '已跳过本次检查，没有命令输出。',
  emptyCommandOutput: '命令没有输出。',
  checkSkipped: '已跳过',
  checking: '正在检查这一次的结果……',
  checkUnrunnable: '无法运行',
  unrunnableHint: (program: string, reason: CheckUnrunnableReason) =>
    reason === CheckUnrunnableReason.NotFound ? `找不到程序 ${program}` : `程序 ${program} 没有执行权限`,
  commandCheck: (command: string) => `运行 ${command}`,
  reviewCheck: 'AI 评审',
  pageCheck: '页面体检',
  timedOut: '超时',
  noResult: '还没有产出。',
  retryFeedback: '上次未通过的原因',
  changesEmpty: '这一步没有记录改动。',
  commit: (sha: string) => `提交 ${sha.slice(0, 8)}`,
  noAttempt: '这一步还没有开始。',
} as const;

export const NODE_PAGE_COPY = {
  back: (key: string, title: string) => `← ${key} · ${title}`,
  actions: '操作',
  instructions: '指令',
} as const;

export const INBOX_COPY = {
  title: '需要你处理',
  lede: 'AI 遇到需要你决定的事情时会出现在这里，处理后任务会继续；做完、等你合并的结果列在最后。',
  // 两组（D119）
  waiting: '等你回答或决定',
  noneWaiting: '没有等你回答或决定的事情。',
  toMerge: '等你合并',
  empty: '没有需要处理的事情',
  emptyBody: 'AI 提问、请求权限或需要你验收时会出现在这里。',
  open: (n: number) => (n === 0 ? '需要你处理' : `需要你处理（${n}）`),
  kind: {
    [InboxKind.Question]: 'AI 提问',
    [InboxKind.Permission]: '权限请求',
    [InboxKind.Acceptance]: '等你验收',
    [InboxKind.Plan]: '计划待确认',
    [InboxKind.Failure]: '任务失败',
    [InboxKind.Delivery]: '待合并',
    [InboxKind.ScheduleFailure]: '定时任务没能开始',
  },
  blocking: 'AI 在等这个答案',
  designContinuation: {
    question: '本轮设计还没有提交成功。可以让 AI 在原会话继续，也可以补充说明后继续。',
    options: ['继续当前会话'],
  },
  defaultAssumption: '不回答时 AI 会假设：',
  answerPlaceholder: '输入你的回答……',
  submit: '提交',
  answered: '已发送回答',
  wantsTo: 'AI 想要执行',
  allowOnce: '允许一次',
  allowTask: '本任务内允许',
  allowProject: '此项目始终允许',
  allowSession: '本会话内允许',
  grantDirectory: (dir: string) => `工作区内目录：${dir}。仅复用相同命令；脚本入口变更后重新判断。`,
  alwaysRemembers: (patterns: string) =>
    `「此项目始终允许」会为本项目记住 ${patterns}，之后的会话不再询问；可在项目设置中撤销。`,
  reject: '拒绝',
  accept: '通过',
  rejectStep: '驳回',
  rejectPlaceholder: '说明需要怎么改……',
  confirmPlan: '去确认',
  retry: '重试',
  cancelTask: '取消任务',
  viewResult: '去查看',
  dismiss: '忽略',
  inTask: (key: string, title: string) => `${key} · ${title}`,
  inStep: (title: string) => `步骤「${title}」`,
  fromKnowledge: '知识问答',
  fromPpt: 'PPT',
  planBody: (version: number) => `AI 写好了计划（第 ${version} 版），确认后开始执行。`,
  deliveryReady: '结果已经就绪，等你合并或创建 PR。',
  viewAll: '查看全部',
  done: '已处理',
} as const;

export const BROWSER_TEST_COPY = {
  target: '测试地址',
  targetPlaceholder: '/orders 或 https://test.example.com/orders',
  writes: '允许写入的接口',
  writesPlaceholder: 'POST /api/orders',
  writesHint: '每行一个 HTTP 方法和完整路径。留空时拦截写请求。',
  approved: '我确认这是测试环境，并授权本任务访问该站点及发送上面列出的写请求。',
  invalidScope: '填写有效的测试地址、允许写入的接口并确认授权',
  noWrites: '拦截写请求',
  screenshots: '测试截图',
  browser: '测试浏览器',
  watching: '正在观看 · 由测试操作',
  desktopOnly: '在桌面应用中观看实时测试页面。',
  waitingPage: '等待测试打开网页。',
  finishedPage: '测试页签已关闭，可查看下方记录。',
  actions: '操作与请求',
  records: '操作记录',
  hideRecords: '收起记录',
  focus: '专注观看',
  backToBrowser: '返回浏览器',
  follow: '跟随最新',
  readingHistory: '正在查看历史',
  newActions: (count: number) => `${count} 条新记录`,
  allActions: '全部',
  failedActions: '失败',
  withRequests: '有请求',
  noActions: '暂无操作记录。',
  noRequests: '此操作没有发出请求。',
  requestCount: (count: number) => `${count} 个请求`,
  noMatchingActions: '没有符合条件的操作。',
  zoom: '画面缩放',
  zoomFit: '适应窗口',
  resetView: '复位画面',
  panHint: '拖动画面平移',
  recordTool: {
    browser_open: '打开页面',
    browser_click: '点击',
    browser_type: '输入',
    browser_select: '选择',
    browser_press: '按键',
    browser_viewport: '切换尺寸',
    browser_wait_for: '等待页面状态',
  } as Record<string, string>,
  actionPassed: '已执行',
  actionFailed: '未完成',
  capture: '保存截图',
  attempt: (number: number) => `第 ${number} 次测试`,
} as const;
