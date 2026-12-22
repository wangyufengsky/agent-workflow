/** The assistant-first home page (28 §2, D111). */
export const HOME_COPY = {
  /** The wordmark of the opening animation (28 §5): `lead` then the emphasised `emphasis`. */
  mark: { lead: 'Everything is a', emphasis: 'Workflow.' },
  tagline: '万事皆流程，执行由你掌控。',
  welcome: '今天想做什么？',
  welcomeHint: '直接提问，或选择一个工作流立即启动',
  welcomeChoices: {
    task: '拆解需求、自动编码与验证',
    knowledge: '结合仓库代码与文档精准溯源',
    deck: '基于资料生成大纲并精修演示',
  },
  deck: 'PPT',
  placeholder: '输入消息，或输入 / 选择工具或发起协作',
  conversationPlaceholder: '继续对话，输入 / 选择工具或发起协作',
  inputLabel: '告诉助手，或开始任务',
  startTask: (workflow: string) => `开始任务 · ${workflow}`,
  askInstead: '改为问助手',
  send: '发送',
  startNow: '直接开始',
  /** The workflows panel under「直接开始」(36 §5). */
  pickWorkflow: '选择流程开始任务',
  changeWorkflow: '换一个流程',
  customWorkflows: '自定义',
  moreWorkflows: (n: number) => `更多流程 ${n}`,
  moreWorkflowsLabel: '更多流程',
  tryAsking: '试试问',
  suggestions: ['列出我的项目', '哪些事需要我处理', '每周一早上 9 点给项目补单元测试', '把最近一次知识问答做成 PPT'],
  newConversation: '新对话',
  batch: '批量运行',
  schedule: '定时运行',
} as const;

/** The opening animation (28 §5, D113); its wordmark and tagline are `HOME_COPY`'s. */
export const SPLASH_COPY = {
  title: 'Agent Workflow',
  failed: '后台服务没能启动',
  failedBody: '原因已写入日志。可以退出后重新打开应用。',
  quit: '退出',
} as const;
