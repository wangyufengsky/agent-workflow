# agent-workflow 文档索引

> 状态：v1.0 开发完成（M0–M6，2026-10-20），验收见 [16-acceptance-v1.0.md](16-acceptance-v1.0.md)；进度与各里程碑的差异见 [05-dev-plan.md](05-dev-plan.md)。

agent-workflow 是一个本地桌面应用。用户可以先和助手讨论，再选择项目和流程。AI（托管的 opencode 1.19.0）在独立 Git worktree 中完成开发，用户查看结果并决定是否合并。各项工具在同一套界面中按需打开。

| 文档 | 内容 | 读者 |
| --- | --- | --- |
| [01-product.md](01-product.md) | 产品定义、日常入口、v1.0 交付范围与验收 | 全员 |
| [02-decisions.md](02-decisions.md) | 已确认决策记录（含讨论结论） | 全员 |
| [03-architecture.md](03-architecture.md) | 技术选型、进程拓扑、模块划分、目录结构、依赖清单 | 开发 |
| [04-project-plan.md](04-project-plan.md) | 里程碑、工期、风险 | 全员 |
| [05-dev-plan.md](05-dev-plan.md) | 技术验证项与逐里程碑任务分解、完成标准 | 开发 |
| [06-coding-standards.md](06-coding-standards.md) | 代码开发规范 | 开发 / AI 助手 |
| [07-testing-standards.md](07-testing-standards.md) | 测试规范 | 开发 / AI 助手 |
| [08-enums-and-errors.md](08-enums-and-errors.md) | 枚举、常量、错误码 | 开发 |
| [09-state-machines.md](09-state-machines.md) | 任务 / 节点 / 尝试等状态机 | 开发 |
| [10-data-model.md](10-data-model.md) | SQLite 表结构与 JSONL 日志布局 | 开发 |
| [11-api.md](11-api.md) | 后端 REST API 与 SSE 事件 | 开发 |
| [12-mcp-tools.md](12-mcp-tools.md) | 内部 MCP 工具定义与 opencode 集成 | 开发 |
| [13-builtin-workflows.md](13-builtin-workflows.md) | 内置流程与内置角色 | 开发 / 产品 |
| [14-ui-spec.md](14-ui-spec.md) | 页面与路由、项目会话与协作、主题配置、设计稿改进 | 开发 / 设计 |
| [15-assistant.md](15-assistant.md) | 应用助手（v1.1）设计与 v1.0 预留 | 全员 |
| [16-acceptance-v1.0.md](16-acceptance-v1.0.md) | v1.0 验收报告：01 §5 逐条的验证方法、结果与证据，需要用户完成的项 | 全员 |
| [18-knowledge.md](18-knowledge.md) | 知识问答（v1.1）：页面、数据、API、研究员与引用校验 | 全员 |
| [19-insights.md](19-insights.md) | 质量与用量（v1.1）：指标口径、页面与钻取、API、性能 | 全员 |
| [20-batch-tasks.md](20-batch-tasks.md) | 固定模板批量任务（v1.1）：创建、目标、并发、批量视图与批量交付 | 全员 |
| [21-review-feedback.md](21-review-feedback.md) | PR 审查意见回流（v1.2）：取回意见、按意见修改、推送回同一个 PR | 全员 |
| [22-scheduled-tasks.md](22-scheduled-tasks.md) | 定时任务（v1.2）：频率与时区、到点运行、补跑与跳过、失败暂停、页面、数据与 API | 全员 |
| [23-ppt.md](23-ppt.md) | PPT 制作（v1.2）：场景、大纲与逐页制作、版式与主题、导出、与助手 | 全员 |
| [25-conversation-stream.md](25-conversation-stream.md) | 会话流重设计（v1.2 体验修正）：共用的固定高度会话流、思考显示、结束后收起、增量存储（D102–D104） | 开发 / 设计 |
| [26-canvas.md](26-canvas.md) | 流程画布与流程页重设计：视图控件、自动布局、节点卡片、+ / − 编辑、流程编辑页 | 开发 / 设计 |
| [27-git-workbench.md](27-git-workbench.md) | Git 工作台（重做，v1.2）：手动提交 / 推送 / 合并、AI 审查、与任务 worktree 的边界、三栏界面 | 全员 |
| [28-home-assistant.md](28-home-assistant.md) | 以助手为主的主页（一个输入框两种模式、对话中视图、与 ⌘J 面板的接力）、助手能力盘点、打开动画 | 全员 |
| [29-browser.md](29-browser.md) | 内置浏览器与页面预览（设计已确认，B1 已实现）：预览服务、浏览器宿主与动作层、执行 MCP 浏览器工具、AI 访问（内网）网站与登录、页面体检、预览页签、接入的模块（D120–D125） | 全员 |
| [30-attachments.md](30-attachments.md) | 统一附件输入（设计稿，未实现）：任务、助手、「再改改」带文本文件／项目文件，保存、范围与模型输入 | 全员 |
| [31-requirements-checklist.md](31-requirements-checklist.md) | 需求验收清单（设计稿，未实现）：可编辑清单、核验步骤、逐项结论与过期、人工确认、交付提醒 | 全员 |
| [33-team.md](33-team.md) | 团队（v1.3，已实现，待检查）：按项目统计成员的提交与质量信号、纵向与横向对比图表、AI 成员分析（不评分、不排名，D128–D131） | 全员 |
| [34-initiatives.md](34-initiatives.md) | 需求计划（N1「需求拆解」与 N2a 引擎 + 组合模板已实现；N2b AI 拆解与细化的决策 D133、D136 已确认，待实现）：大需求拆成工作包与阶段、每个工作包是一个普通任务、合入后解锁下游、逐步细化；组合模板把几个小流程按阶段预先排好（§15） | 全员 |
| [35-assistant-charts.md](35-assistant-charts.md) | 助手画图（v1.3，已实现，待检查）：`show_chart` / `show_flowchart` 工具、消息流 `chart` 条目、共用图表组件、无障碍与四主题（D138–D142） | 全员 |
| [36-compact-composer.md](36-compact-composer.md) | 精简助手输入区（已实现，待检查，D143–D145）：用量改为按需查看、附件与上下文收进「+」菜单、「直接开始」默认收起并在框内展开 | 全员 |
| [37-storage.md](37-storage.md) | 存储空间与磁盘清理（D157）。运行环境页按类别统计占用，手动清理旧日志与旧任务的会话记录 | 全员 |
| [38-convergence.md](38-convergence.md) | 功能收敛的历史决策（D158）。全局模式、导航与设置展示由 52 取代 | 全员 |
| [40-agents-md.md](40-agents-md.md) | 项目的 AGENTS.md（已实现，待检查，D202–D205）：项目详情查看默认分支上的 AGENTS.md，让 AI 在独立任务里生成或补充，可选加入「在 Agent Workflow 中工作」规则 | 全员 |
| [41-skills.md](41-skills.md) | 内置 skill（已确认，SK-01–SK-05 全部实现，D206–D212）：用 opencode 原生 `skills.paths` 注入应用自带的 skill、按 agent 白名单、屏蔽用户个人与项目的 skill；助手为主要使用者（7 个，含画图与预览段的迁移），任务会话 3 个；写法规范与测试 | 全员 |
| [39-office-files.md](39-office-files.md) | Word 与 Excel 文件（已实现，待检查，D193–D201）：上传 .docx / .xlsx 时提取文字、Excel 概览与表格查询工具、助手生成与修改文件、预览与另存为、依赖与上限 | 全员 |
| [43-workflow-experience.md](43-workflow-experience.md) | 项目对话、任务验收与交付改进（共 12 项，第一批已实现），含会话续接、重验、流程图前置、计划存为模板、PR 状态与跨功能关联 | 全员 |
| [44-project-design.md](44-project-design.md) | 项目设计工作台（设计稿，核心口径已确认）：面向已有仓库的现状技术设计工作台、程序扫描与大纲确认、分片实时生成、图下钻与显式离线 HTML 站点导出 | 全员 |
| [45-design-git-integration.md](45-design-git-integration.md) | 项目设计与 Git 审查、版本对比融合（已实施，v1.8.0）：基于现有设计数据的轻量知识索引、两段式变更影响分析、提交审查增强、双版本对比与按变更增量更新设计 | 全员 |
| [46-design-ecosystem-integration.md](46-design-ecosystem-integration.md) | 项目设计知识与助手、全模块联动方案（已实施）：内置助手 Skill 与零 AI 影响快查、设计/对比一键生成 PPT、任务交付影响初筛与回归测试预填、知识问答增强与 `data-explorer` 模板 | 全员 |
| [50-agent-workbench-v2.md](50-agent-workbench-v2.md) | 工作台 2.0 的用户旅程、功能范围、数据归属与升级要求 | 全员 |
| [51-agent-workbench-v2-goal.md](51-agent-workbench-v2-goal.md) | 三批实施顺序、逐项验收和交接要求 | 开发 / 测试 |
| [52-assistant-workspace.md](52-assistant-workspace.md) | 助手工作区 A 版定稿、取消全局模式、项目会话、协作、浏览器与评审修复 | 全员 |
| [53-assistant-workspace-goal.md](53-assistant-workspace-goal.md) | A 版 Goal 提示词、三批三个 PR 的分工、验收与独立审查交接 | 开发 / 测试 |
| [54-assistant-workspace-refinement.md](54-assistant-workspace-refinement.md) | 助手工作区复审后的三批改造计划，含十项审查观察、六项体验目标和视觉验收 | 产品 / 开发 / 测试 |
| [56-session-collaboration.md](56-session-collaboration.md) | 主会话与嵌套协作详细设计（首版开发稿），含完整页直达、原地提问、跨工作引用与[交互原型](design/session-collaboration/index.html) | 产品 / 开发 / 测试 |
| [57-unified-main-agent.md](57-unified-main-agent.md) | 主 Agent、工具发现与工作区目标，含[实施记录](design/unified-main-agent/implementation.md)和[主线联合验收](design/unified-main-agent/acceptance.md) | 产品 / 开发 / 测试 |
| [58-personal-workbench.md](58-personal-workbench.md) | 个人工作台，含待办、工作志、笔记、检索与导出、[报告生成和定时整理](58-personal-workbench.md#reports)、主 Agent 交接与 [V2 原型](design/personal-workbench/index.html) | 产品 / 开发 / 测试 |
| [59-work-continuity.md](59-work-continuity.md) | 可用性与工作连续性，含 6 个 PR、12 个问题的验收条件、旧逻辑清理与三段独立桌面旅程 | 产品 / 开发 / 测试 |
| [60-conversation-cards.md](60-conversation-cards.md) | 对话流统一卡片（P0–P2 已实现），含文件拖放、文字与卡片引用、问答与文稿、委派、业务链接和相关工作 | 产品 / 开发 / 测试 |
| [61-main-conversation-continuity.md](61-main-conversation-continuity.md) | 主会话引用、五类工作往返与一次性条件唤醒，含修复前实测与 [v2.0.19 联合验收](design/main-conversation-continuity/acceptance.md) | 产品 / 开发 / 测试 |
| [62 · SSH 远程服务器工作台](62/README.md) | 自然语言连接、自动校验主机指纹、记住对话目标、AI 操作时自动展开侧栏、复用 63 传输原件、人工接管、编辑和多环境对比，含[交互原型](62/index.html)和[开发计划](62/plan.md)（A 至 E 已实现） | 产品 / 开发 / 测试 |
| [63 · 本地文件引用与大文件支持](63/README.md) | 桌面文件选择与拖放、快照与路径引用、AI 按需读取和 SSH 文件来源，含[开发计划](63/plan.md)（A、B 已实现） | 产品 / 开发 / 测试 |
| [64 · 在 AW 使用宿主 OpenCode 的能力](64/README.md) | 宿主工具与 MCP 已实现。Skill 直接选用和自定义命令待实施，含[三个 PR 与验收用例](64/plan.md) | 产品 / 开发 / 测试 |

## 维护规则

角色助手与桌宠的阶段设计、临时鲸鱼素材及后续原创角色替换路线见 [32-companion-assistant.md](32-companion-assistant.md)。

- 改枚举、状态机、API、MCP 工具、表结构时，**同一个提交**更新对应文档。
- 文档只写结论和约束，不写过程记录；过程讨论结论进 `02-decisions.md`。
- 设计稿 `opencode-workflow-design-showcase/` 只作为视觉与交互参考，以本目录文档为准；二者冲突时按 [14-ui-spec.md](14-ui-spec.md) 的改进清单执行。
