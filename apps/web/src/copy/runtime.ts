import {
  McpToolName,
  OpencodeIssue,
  OpencodeMode,
  type RuntimeDTO,
  RuntimeStatus,
  readOnlyStatementGroups,
} from '@aw/shared';
import { DATABASES_COPY } from './databases.ts';

export const RUNTIME_STATUS_LABEL: Record<RuntimeStatus, string> = {
  [RuntimeStatus.NotInstalled]: 'OpenCode 未安装',
  [RuntimeStatus.VersionMismatch]: 'OpenCode 版本不符',
  [RuntimeStatus.Stopped]: 'OpenCode 未启动',
  [RuntimeStatus.Starting]: 'OpenCode 启动中',
  [RuntimeStatus.Ready]: 'OpenCode 运行中',
  [RuntimeStatus.Crashed]: 'OpenCode 已退出',
};

export function runtimeLabel(runtime: RuntimeDTO) {
  if (runtime.status !== RuntimeStatus.NotInstalled && runtime.external) {
    if (runtime.status === RuntimeStatus.Ready) return 'OpenCode 已连接';
    if (runtime.status === RuntimeStatus.Starting) return 'OpenCode 连接中';
    if (runtime.status === RuntimeStatus.Crashed) return 'OpenCode 未连接';
  }
  return RUNTIME_STATUS_LABEL[runtime.status];
}

export const CONNECTION_COPY = {
  title: 'OpenCode 连接',
  mode: '启动方式',
  modes: {
    [OpencodeMode.Auto]: '优先复用',
    [OpencodeMode.External]: '仅复用',
    [OpencodeMode.Managed]: '由 AW 启动',
  },
  descriptions: {
    [OpencodeMode.Auto]: '先连接本机 OpenCode。默认端口没有服务且未保存密码时，AW 会自行启动。',
    [OpencodeMode.External]: '只连接指定的本机服务。连接失败时可修改设置或重新连接。',
    [OpencodeMode.Managed]: 'AW 会自行启动独立的 OpenCode，退出时一并关闭。外部服务不会自动打开 AW。',
  },
  port: '本机端口',
  username: '用户名',
  password: '服务密码',
  optional: '未设密码可留空',
  preset: '需要认证时使用默认密码',
  disablePreset: '不用默认密码',
  keepPreset: '保留默认密码',
  noPassword: '保存后不使用密码',
  reenter: '请重新输入服务密码',
  retained: '已加密保存，留空保留',
  clear: '清除已存密码',
  keep: '保留已存密码',
  changed: '端口或用户名已更改，请为新地址填写密码。保存后会清除原地址的密码。',
  local: '仅连接 127.0.0.1。手动填写的服务密码由 AW 加密保存。',
  follow: '随本机 OpenCode 自动打开 AW',
  followHint: '只跟随上面指定的服务。插件首次加载工作目录时打开一次，空闲服务会等到首次访问。',
  save: '保存设置',
  connect: '保存并连接',
  saved: '已保存',
  warning: '更换连接会中断 AW 中进行的任务。',
  plugin: '首次启动会在用户目录的 .opencode/plugins 下安装 AW 插件。',
  host: '复用时，原有会话与插件继续运行。网络、代理和进程环境沿用该服务的启动配置。',
  validation: '端口范围为 1–65535。用户名不能为空或包含冒号。',
  issues: {
    [OpencodeIssue.Offline]: '本机端口没有服务。请启动 OpenCode，或选择由 AW 启动。',
    [OpencodeIssue.Unauthorized]: 'OpenCode 认证失败。请核对用户名，重新输入服务密码后点「保存并连接」。',
    [OpencodeIssue.Credentials]: '无法读取已保存的凭据。请先解锁凭据，或重新填写密码。',
    [OpencodeIssue.InvalidServer]: '这个端口没有返回有效的 OpenCode 健康信息，请核对端口和服务状态。',
    [OpencodeIssue.PluginInstall]: 'AW 插件未能安装，请检查用户目录下 .opencode 的写入权限。',
    [OpencodeIssue.PluginMissing]: '该目录还没有加载当前的 AW 插件。请在工作结束后重新打开 OpenCode，再连接 AW。',
    [OpencodeIssue.Conflict]:
      '另一个 AW 正在使用插件，或插件、角色、命令、权限规则、MCP 存在重名。已保留原内容，请检查后重连。',
    [OpencodeIssue.Disconnected]: '本机 OpenCode 连接已断开。请确认服务已启动后重新连接。',
    [OpencodeIssue.Integration]: 'AW 工具未能连接，请检查本机服务和插件后重新连接。',
  } satisfies Record<OpencodeIssue, string>,
} as const;

export const RUNTIME_COPY = {
  title: '运行环境',
  lede: '查看 AW 使用的 OpenCode 服务、模型与存储。',
  opencode: 'opencode',
  status: '状态',
  source: '连接方式',
  external: '复用本机服务',
  managed: '由 AW 启动',
  connectedAt: '连接时间',
  reconnect: '重新连接',
  reconnectHint: '只重连 AW，正在执行的 AW 任务会中断。外部 OpenCode 会继续运行。',
  externalMismatch: '本机服务版本不兼容，请核对服务版本或切换启动方式。',
  version: '版本',
  supportedVersions: '支持的版本',
  path: '可执行文件',
  url: '服务地址',
  startedAt: '启动时间',
  restart: '重启 opencode',
  start: '启动 opencode',
  restartHint: '重启会中断正在进行的 AI 会话，之后可以重试。',
  startHint: 'opencode 没有在运行，启动后 AI 会话才能进行。',
  startingHint: '正在启动，稍候即可使用。',
  notHostable: '当前无法托管 opencode，请到环境检测页查看如何安装。',
  openOnboarding: '查看环境检测',
  models: '可用的模型',
  modelsCount: (n: number) => `${n} 个模型`,
  defaultChip: '默认',
  onlyInChip: (names: string) => `仅 ${names}`,
  onlyInHint: '只写在这些项目自己的 opencode 配置里，其他项目用不了。',
  noContextChip: '未声明上下文长度',
  noContextHint:
    '这个模型的 provider 配置里没有写 limit.context：opencode 不会自动压缩对话，较长的任务可能超出上下文而失败。在模型配置里写上 limit.context 与 limit.output。',
  noModels: '还没有可用的模型。在终端登录一个模型提供方：',
  modelsPending: 'opencode 启动后显示。',
  logs: 'opencode 日志',
  logsTail: '显示行数',
  logsRefresh: '刷新',
  logsEmpty: 'opencode 还没有运行过，暂无日志。',
  logsFile: (file: string) => `最新的日志文件：${file}`,
} as const;

export const TOOLS_COPY = {
  title: 'MCP 工具',
  lede: 'AI 会话通过这些工具与本应用交互：读取上下文、提交计划与结果、提问、只读查询数据库。每种会话只能用允许的工具。',
  allowedKinds: '可用于',
  inputSchema: '输入参数（JSON Schema）',
  modelDescription: '给模型的说明',
  /** What each tool lets the AI do (12 §6), in the user's words. */
  description: {
    [McpToolName.GetSubmissionGuide]: '查询当前步骤的提交工具、参数、示例和最近一次拒绝原因。',
    [McpToolName.GetTaskContext]: '读取任务的需求、当前步骤、检查方式、前面步骤的结果，以及用户的回答与反馈。',
    [McpToolName.UserSkill]: '查看本轮可用的 Skill、读取版本资料，或按当前权限运行脚本。',
    [McpToolName.Recall]: '按页取回当前会话中已完成工具的原始文本。',
    [McpToolName.GetNodeOutput]: '读取本任务中某个已完成步骤的完整产出：摘要、改动文件、注意事项与检查结果。',
    [McpToolName.GetTaskDiff]: '查看任务工作区相对基线的改动：文件列表，或某个文件的 diff。',
    [McpToolName.DelegateReadonly]: '并行委派至多两个独立的只读问题，并返回固定提交与证据。',
    [McpToolName.InspectDelegation]: '在委派的固定提交中列目录、搜索或读取代码。',
    [McpToolName.SubmitDelegation]: '把委派结论及其证据位置返回父步骤。',
    [McpToolName.ReadAttachment]: '分页读取用户附加的资料（提示词里只放了开头时）。',
    [McpToolName.ReadSheet]: '按行分页读取附加的 Excel 中某个工作表。',
    [McpToolName.QuerySheet]: '对附加的 Excel 中某个工作表做筛选、分组、汇总与排序。',
    [McpToolName.ReadTaskArtifact]: '读取任务产物',
    [McpToolName.WriteTaskText]: '发布文本产物',
    [McpToolName.WriteTaskDocx]: '发布 Word 产物',
    [McpToolName.WriteTaskXlsx]: '发布 Excel 产物',
    [McpToolName.EditTaskXlsx]: '修改 Excel 产物',
    [McpToolName.RunExcelScript]: '运行 Excel 脚本',
    [McpToolName.ReadOfficeFile]:
      '读取工作目录里的 Word / Excel 文件：Word 分页读正文，Excel 先看概览再按工作表分页读行。',
    [McpToolName.SubmitPlan]: '提交计划：步骤、角色、指令与依赖。计划不合规时返回问题，AI 修改后再提交。',
    [McpToolName.SubmitResult]: '步骤完成后提交结果；每次尝试只能提交一次，之后进入检查。',
    [McpToolName.BrowserSubmitReport]: '提交浏览器测试的结论、逐项结果和截图证据。',
    [McpToolName.SubmitReview]: '提交评审结论：通过，或列出问题及位置。',
    [McpToolName.AskUser]: '向你提问。阻塞的问题会让步骤停下来等你回答；不阻塞时 AI 按默认假设继续。',
    [McpToolName.ReportProgress]: '上报一句当前进展，显示在任务页上。',
    [McpToolName.DbListConnections]: '列出项目关联的数据库连接。',
    [McpToolName.DbDescribe]: '查看数据库的表结构。',
    // The allowed statements depend on the connection's database (24 §4).
    [McpToolName.InvestigateDatabase]: '在已绑定的数据库上开展多轮只读调查，返回脱敏结论、调查编号与查询证据。',
    [McpToolName.DbQuery]: `只读查询数据库：每次一条只读语句（${readOnlyStatementGroups()
      .map((g) => `${g.types.map((t) => DATABASES_COPY.typeLabel[t]).join('、')} 允许 ${g.statements.join(' / ')}`)
      .join('；')}），限制行数与时间。`,
    [McpToolName.SubmitAnswer]:
      '知识问答：提交带引用的回答。引用的文件、行号或数据库连接不存在时返回问题，AI 修正后再提交。',
    [McpToolName.SubmitOutline]: 'PPT：提交大纲（每页的版式、标题与要点）以及 AI 对听众、时长的理解和假设。',
    [McpToolName.SubmitSlide]: 'PPT：按页码提交一页的内容与讲稿。字段超出版式的字数限制时返回问题，AI 精简后再提交。',
    [McpToolName.ListDesignFiles]: '在当前设计范围内按路径查找文件。',
    [McpToolName.SearchDesigns]: '按关键词搜索项目设计与章节，或按模板列出设计。',
    [McpToolName.ReadDesignSection]: '分页读取设计章节的范围、内容与证据。',
    [McpToolName.SubmitDesignOutline]: '提交项目设计大纲与各章节的分析范围。',
    [McpToolName.SubmitDesignSection]: '逐章提交项目设计的正文、文件详情与关系图。',
    [McpToolName.SubmitDesignReview]: '提交项目设计的复审结论与源码证据。',
    [McpToolName.SubmitFindings]:
      'Git 工作台：提交审查结论与结构化问题（严重度、类别、文件、行、建议）。文件不在本次改动中或行号越界时返回问题，AI 修正后再提交。',
    [McpToolName.SubmitCommitMessage]: 'Git 工作台：提交草拟的提交信息（标题与正文），填进提交框由你修改。',
    [McpToolName.SubmitMemberAnalysis]:
      '团队：提交一位成员的工作总结、亮点与值得关注之处（都要引用提交）和抽样评审的问题；不打分。引用的提交不在时间段内或文件、行号不对时返回问题，AI 修正后再提交。',
    [McpToolName.SubmitBreakdown]:
      '需求计划：提交 AI 拆解出的阶段、工作包与需求覆盖表。依赖成环、流程不在允许范围、改动了已开始的工作包等返回问题，AI 修正后再提交。',
    [McpToolName.BrowserOpen]: '浏览器：打开任务的页面预览（需要时先启动它），或按「网站」设置打开网站；返回页面结构。',
    [McpToolName.BrowserSnapshot]: '浏览器：读取当前页面的结构，可操作的元素带编号。',
    [McpToolName.BrowserClick]: '浏览器：点击页面上的元素；被遮住、不可见或禁用时返回原因。',
    [McpToolName.BrowserType]: '浏览器：在输入框里输入文字，可先清空、输入后按回车。',
    [McpToolName.BrowserSelect]: '浏览器：在下拉框里选择选项。',
    [McpToolName.BrowserPress]: '浏览器：按一个键，如回车、Esc、方向键。',
    [McpToolName.BrowserWaitFor]: '浏览器：等某段文字在页面上出现或消失。',
    [McpToolName.BrowserInspect]: '浏览器：查看元素的位置、尺寸、是否被遮住与部分样式。',
    [McpToolName.BrowserLogs]: '浏览器：查看控制台错误、未捕获的异常与失败的请求。',
    [McpToolName.BrowserViewport]: '浏览器：切换桌面、平板或手机尺寸。',
    [McpToolName.AnalyzeImage]: '请图像处理员读取当前任务的图片资料或浏览器截图。',
    [McpToolName.ProcessDocument]: '请文档处理员读取所选文件并返回分析，或生成文档版本。',
    [McpToolName.TestCaseSave]: '逐条保存功能测试用例。导入案例时保留原编号和来源位置。',
    [McpToolName.TestCaseRun]: '在本轮测试环境执行已保存的指定用例版本，并收集实测证据。',
    [McpToolName.TestCaseRevise]: '记录用例修订的原因、依据与变化，保留原版本及其实测结果。',
    [McpToolName.TestRunRead]: '按运行轮次、用例、步骤或事件序号读取功能测试证据。',
    [McpToolName.TestIdeConfigurations]: '读取当前项目的 IDEA 运行配置，识别模块、Java 主类与 JDK。',
    [McpToolName.TestEnvironmentPrepare]: '在任务授权范围内启动或连接测试环境并检查就绪状态。',
    [McpToolName.TestReportSubmit]: '用本轮实测记录生成可阅读和导出的功能测试报告。',
    [McpToolName.BrowserScreenshot]: '浏览器：截图并保存给你看；模型支持图片时也能看到截图。',
  } satisfies Record<McpToolName, string>,
} as const;
