# 57D · 应用工具与工作区的关系

[主设计](../../57-unified-main-agent.md) · [工作区解析与迁移](workspaces.md) · [运行时](runtime.md) · [验收](verification.md)

基线为 `6f13a979`。在临时应用上调用助手 MCP 的 `tools/list`，得到 254 个不同的短名、185,025 字节。下表逐名列出，按主目标归类，每项只列一次。省略 `agent-workflow-app_` 前缀。链接是核查入口，同组工具可能还会调用其他模块。表格按[工作区语义](workspaces.md)列出业务目标。注册核对覆盖全部，真实模型只抽取了代表任务。专业执行 MCP、原生工具、外部连接和两个通用入口均不占这 254 项。

**迁移核对。** 加上 [#334](https://github.com/wangyufengsky/agent-workflow/pull/334) 的个人工作台 17 项和 [56](../../56-session-collaboration.md) 的关联工作查询、[61](../../61-main-conversation-continuity.md) 的一次性条件接续和 [62](../../62/README.md) 的远程操作，共 284 个业务短名。[工具目录](../../../packages/server/src/modules/assistant/assistant.tool-guides.ts)保留 12 项直连，271 项通过 `app_call` 调用，旧 `delegate_work` 只供在途请求兼容。另有 `app_tools` 和 `app_call` 两个通用入口。物理请求还要按角色和环境裁剪。逐名验证见[注册表对照](../../../packages/server/src/modules/assistant/assistant.inventory.int.test.ts)，授权分类见[委派范围对照](../../../packages/server/src/modules/assistant/assistant.delegated-catalog.int.test.ts)。

工具有多个影响范围时全部生效。例如在指定工作树暂存又提交会改变局部索引和共享分支。影响范围与直连或按需两种传输方式彼此独立。注册定义关联策略和业务服务，不能靠名字前缀、表格顺序或模型推断授权。

## D1. 工作树、版本和仓库

| 注册工具短名 | 目标 | 调用约束 | 核查入口 |
| --- | --- | --- | --- |
| `git_status`、`git_changes`、`git_changeFile` | 工作树 | 分支、未提交、暂存、冲突、单文件补丁从同一个选中目录读取。拆开状态中的仓库级信息。 | [repository](../../../packages/server/src/modules/repository/repository.service.ts) |
| `git_stage`、`git_unstage`、`git_createCommit` | 工作树 | 暂存、撤暂存、提交只碰所选索引。提交前核实暂存内容，操作对象是整份索引。 | [repository](../../../packages/server/src/modules/repository/repository.write.ts) |
| `git_pull`、`git_switchBranch` | 工作树＋仓库 | 拉取和切分支影响当前检出。校验本地修改、操作中状态、受管分支与其他占用。 | [repository](../../../packages/server/src/modules/repository/repository.write.ts) |
| `git_createBranch` | 按参数 | 创建分支是仓库动作。起点的 HEAD 依赖目录。switch=true 还需该目录写权。 | [repository](../../../packages/server/src/modules/repository/repository.write.ts) |
| `git_branches` | 仓库＋工作树 | 分支集合跨目录共享，current 仅标记该工作树检出的分支。 | [repository](../../../packages/server/src/modules/repository/repository.service.ts) |
| `git_log`、`git_commit`、`git_diff`、`git_diffFile`、`git_tree`、`git_file` | 版本 | HEAD 等相对引用在选中目录解析。明确的 SHA、树和两端比较按原语义读对象库，保留根提交的空树。git_commit 查询已有提交。 | [repository](../../../packages/server/src/modules/repository/repository.service.ts) |
| `git_fetch`、`git_pushPreview`、`git_push`、`git_deleteBranch`、`git_createPullRequest` | 仓库或远端 | 抓取、推送预览、推送、删分支及 PR 固定项目、远端、源和目标引用。保护占用分支，不能从当前目录推导交付许可。 | [repository](../../../packages/server/src/modules/repository/repository.write.ts) |
| `git_merge`、`git_mergeWithAi` | 显式合并目标 | 按 source、target 和策略合并。目标检出位置与临时树沿用合并服务。AI 解冲突创建独立任务。 | [repository](../../../packages/server/src/modules/repository/repository.write.ts) |
| `worktrees_list`、`worktrees_prune` | 仓库 | 列出工作树及归属，清理沿用任务残留与 Git prune 规则。未归属任务不等于可删，助手目录单独释放。 | [repository](../../../packages/server/src/modules/repository/repository.service.ts) |
| `gitReviews_start` | 按审查类型 | 未提交目标跟工作树。commit、branch、range、compare 沿用提交、合并基点和端点规则，保留证据来源。 | [git-reviews](../../../packages/server/src/modules/git-reviews/git-reviews.service.ts) |
| `gitReviews_list`、`gitReviews_get`、`gitReviews_stop` | 项目或报告 | 列表按项目，读取、停止按报告。检查现状时使用原来源。项目下的历史不能伪装成当前目录的报告。 | [git-reviews](../../../packages/server/src/modules/git-reviews/git-reviews.service.ts) |

## D2. 项目、任务与验证

| 注册工具短名 | 目标 | 调用约束 | 核查入口 |
| --- | --- | --- | --- |
| `ssh_list_servers`、`ssh_use_server`、`ssh_exec`、`ssh_list_files`、`ssh_read_file`、`ssh_edit_file`、`ssh_upload`、`ssh_download`、`ssh_terminal_open`、`ssh_terminal_read`、`ssh_terminal_write`、`ssh_terminal_close` | 主会话选择的远程服务器 | 主会话可按需查询已保存配置，用 Critical 操作登录并加入，也可由用户选入。后续按对话和实际连接校验。委派、定时和条件唤醒不继承。只读角色可浏览、读取和下载到新会话文件。命令、上传、远程编辑、共享终端开启、输入和关闭走 Critical，指定工作区下载还要写入授权。 | [SSH](../../../packages/server/src/modules/ssh/index.ts) |
| `projects_list`、`projects_get`、`projects_update`、`projects_setDbConnections`、`projects_removeAllowedBash`、`projects_clearHosting`、`projects_delete` | 项目 | 配置、关联、删除均用项目记录。删除前复查活跃工作区、后台任务及既有阻断条件。 | [projects](../../../packages/server/src/modules/projects/projects.service.ts) |
| `projects_create`、`projects_previewGitInit`、`projects_initGit` | 用户指定目录 | 委派不可发现或执行。其他会话保留明确的项目导入和 Git 初始化路径契约、预览与确认。不能把会话产物目录自动用作初始化路径。 | [projects](../../../packages/server/src/modules/projects/projects.service.ts) |
| `projects_modules`、`projects_rediscoverModules`、`projects_defaultModuleConfiguration` | 项目默认基线 | 项目模块清单按默认分支的提交发现，配置挂在项目。若新增当前工作树发现，另标来源并分隔缓存。 | [project-modules](../../../packages/server/src/modules/project-modules/index.ts) |
| `projects_startModuleRun`、`projects_stopModuleRun` | 试运行 | 按模块基准、指纹和 runId 启停。运行在临时检出，不能用其结果证明 WB 未提交代码已验证。 | [project-modules](../../../packages/server/src/modules/project-modules/runtime.ts) |
| `previews_get`、`previews_start`、`previews_stop`、`tasks_previewSessions` | 任务实例 | 按 taskId 或任务 id 查预览及相关会话。由预览服务决定启动目录、端口和生命周期，不切换为调用方目录。 | [previews](../../../packages/server/src/modules/previews/previews.service.ts) |
| `projects_agentsMd`、`projects_startAgentsMdTask` | 默认分支与正式任务 | 读取默认分支已提交的 AGENTS.md 或创建维护任务。当前树生效规则由工作区运行时读取。 | [tasks](../../../packages/server/src/modules/tasks/tasks.agents-md.ts) |
| `tasks_list`、`tasks_archiveFinished` | 项目集合 | 任务筛选与批量归档按实际项目、筛选条件及匹配对象数。 | [tasks](../../../packages/server/src/modules/tasks/tasks.service.ts) |
| `tasks_create` | 新任务 | 对话发起的任务、批次、拆解及定时任务可缺省到已绑定项目。保留显式 baseBranch 和默认分支补全。若要承接当前开发，用转任务预览。必须展示创建后是否启动。 | [assistant](../../../packages/server/src/modules/assistant/index.ts) |
| `tasks_get`、`tasks_reviseArtifact`、`tasks_reverifyRequirements`、`tasks_timeline`、`tasks_start`、`tasks_retry`、`tasks_skipCheck`、`tasks_cancel`、`tasks_archive`、`tasks_unarchive`、`tasks_delete`、`tasks_confirmPlan`、`tasks_replan`、`tasks_pause`、`tasks_resume`、`tasks_requestChanges`、`tasks_finishFrontend`、`tasks_reviewComments`、`tasks_reviseFromReview`、`tasks_checkEvidence`、`tasks_designImpact` | 任务 | 按任务、版本和证据 ID 定位。文件路径相对于任务或它的产物。权限及状态转换由任务服务执行。 | [tasks](../../../packages/server/src/modules/tasks/tasks.service.ts) |
| `tasks_updateCheckCommand`、`tasks_deliver` | 任务＋项目 | 更新检查命令时区分 updateProject。交付按任务分支与指定目标，分别展示项目级副作用。 | [tasks](../../../packages/server/src/modules/tasks/tasks.operations.ts) |
| `requirements_get`、`requirements_history`、`requirements_replace`、`plans_saveDraft`、`nodes_get`、`nodes_accept`、`nodes_reject`、`nodes_skip`、`nodes_retry`、`plans_list`、`plans_get` | 需求、计划或节点 | 从需求版本、计划或节点回查所属任务和项目，保留修订与审批语义。 | [tasks](../../../packages/server/src/modules/tasks/tasks.operations.ts) |
| `comparison_disposition`、`comparison_repair`、`comparison_retest`、`functionalTests_read`、`functionalTests_report`、`functionalTests_approveRevision`、`functionalTest_repair`、`functionalTest_rerun` | 测试与比较实例 | 任务、节点、运行和用例版本共同限定目标。保留新旧系统各自目录、服务和写入许可，复测按原引用。 | [assistant](../../../packages/server/src/modules/assistant/index.ts) |
| `tasks_diff`、`tasks_diffFile`、`nodes_diff`、`nodes_diffFile` | 任务工作树或提交 | 任务按原范围使用工作树或提交，节点按节点提交查差异，目录释放后仍可查的提交继续可查。 | [tasks](../../../packages/server/src/modules/tasks/tasks.diff.ts) |
| `batches_list`、`batches_create`、`batches_get`、`batches_deliver` | 批次 | 项目、基准、目标集合和成员任务决定位置。批量交付单独授权。 | [batches](../../../packages/server/src/modules/batches/index.ts) |
| `initiativeTemplates_list`、`initiatives_list`、`initiatives_create`、`initiatives_get`、`initiatives_confirm`、`initiatives_openPhase`、`initiatives_rebreakdown`、`initiatives_refine`、`initiatives_startItem`、`initiatives_confirmMerged`、`initiatives_dropItem`、`initiatives_deliverPhase`、`initiatives_delete` | 计划和阶段 | 模板、计划、工作项和阶段分支按既有关系定位。确认已合并不等于再执行合并。 | [initiatives](../../../packages/server/src/modules/initiatives/index.ts) |
| `schedules_list`、`schedules_create`、`schedules_get`、`schedules_update`、`schedules_pause`、`schedules_resume`、`schedules_run`、`schedules_delete` | 项目定时计划 | 按已保存项目、基准、计划参数触发。与唤醒某个会话分开。 | [schedules](../../../packages/server/src/modules/schedules/index.ts) |
| `inbox_resolve`、`inbox_list`、`inbox_count`、`inbox_dismiss`、`attempts_get`、`attempts_abort` | 待办或尝试 | 按待办、尝试与所属实体解析，取消限制在被指定的运行。 | [attempts](../../../packages/server/src/modules/attempts/index.ts) |

## D3. 专业对象及资料来源

| 注册工具短名 | 目标 | 调用约束 | 核查入口 |
| --- | --- | --- | --- |
| `knowledge_list`、`knowledge_get`、`knowledge_ask`、`knowledge_followUp`、`knowledge_stop`、`knowledge_delete`、`knowledge_citation` | 知识线程＋代码来源 | 按线程和轮次定位。涉及项目文件的首问、追问、引用校验和再读须沿用同一来源。SQL 和网页继续按原来源。 | [knowledge](../../../packages/server/src/modules/knowledge/knowledge.service.ts) |
| `decks_list`、`decks_get`、`decks_create`、`decks_update`、`decks_reviseOutline`、`decks_updateOutline`、`decks_generate`、`decks_reviseSlides`、`decks_updateSlide`、`decks_restoreSlide`、`decks_insertSlide`、`decks_moveSlide`、`decks_deleteSlide`、`decks_stop`、`decks_delete`、`export_deck` | 文稿＋材料 | 文稿、页、版本、模板是目标。项目型生成的代码读取来源另行绑定。导出保留应用打开文稿并由用户选择保存位置的流程。 | [decks](../../../packages/server/src/modules/decks/decks.service.ts) |
| `designs_list`、`designs_staleness`、`designs_lookupImpact`、`designs_get`、`designs_create`、`designs_update`、`designs_updateOutline`、`designs_reviseOutline`、`designs_generate`、`designs_reviseSection`、`designs_incrementalUpdate`、`designs_restoreSection`、`designs_review`、`designs_stop`、`designs_delete` | 设计＋来源 | 扫描、过期检测、影响、生成、审查、恢复以该设计的项目与基准为准。增量已有冻结目录时继续使用它。 | [designs](../../../packages/server/src/modules/designs/designs.service.ts) |
| `designs_listTemplates`、`designs_createTemplate`、`designs_updateTemplate`、`designs_deleteTemplate` | 模板 | 区分项目模板候选、模板自身和编辑权限。项目类型探测标明所读目录。 | [designs](../../../packages/server/src/modules/designs/designs.templates.ts) |
| `designs_export` | 导出目标 | 设计 ID 与显式 targetDir 分开校验，导出前展示实际位置，保留原覆盖限制。 | [designs](../../../packages/server/src/modules/designs/designs.service.ts) |
| `search_designs`、`read_design_section` | 已存设计资料 | 按会话绑定的当前项目发现，受设计可见范围约束。只返回已存资料。 | [assistant](../../../packages/server/src/modules/assistant/index.ts) |
| `team_summary`、`team_member`、`team_commits`、`team_analyses_create` | 项目版本 | 成员、提交和分析按项目与 ref，固定解析出的提交。当前 HEAD 和项目默认分支分开。 | [team](../../../packages/server/src/modules/team/team.service.ts) |
| `team_identities_update`、`team_settings_get`、`team_settings_update`、`team_analyses_list`、`team_analyses_get`、`team_analyses_cancel` | 团队设置或分析 | 按项目、身份映射与分析 ID 操作，历史分析沿用原来范围。 | [team](../../../packages/server/src/modules/team/team.service.ts) |
| `databases_list`、`databases_update`、`databases_delete`、`databases_test`、`databases_catalogs`、`databases_schema`、`databases_query`、`investigate_database` | 连接或调查 | 库、连接、凭据和调查会话限定目标。仅在已绑定的项目有关联连接时发现多步调查。调查专员使用独立目录，查询并不获得项目文件权。 | [database-investigations](../../../packages/server/src/modules/database-investigations/database-investigations.service.ts) |

## D4. 会话、文件与应用

| 注册工具短名 | 目标 | 调用约束 | 核查入口 |
| --- | --- | --- | --- |
| `delegate_work`、`session_spawn` | 委派 | 继承当前目录、另建隔离树或跨项目按委派语义决定。旧入口仅为兼容保留。 | [assistant](../../../packages/server/src/modules/assistant/assistant.collaboration.ts) |
| `list_related_work` | 本次讨论 | 直连只读，根由当前会话确定，可包含可见子会话。仅返回关联对象、状态、待处理和定位。明细走原业务工具，受限角色可从链接查看原件。跨项目结果不转移写权限。 | [assistant](../../../packages/server/src/modules/assistant/assistant.related-work.ts) |
| `session_list`、`session_read`、`session_send` | 其他会话 | 查找、查看、发消息按可见会话 ID。通信不转移文件或工具授权。 | [assistant](../../../packages/server/src/modules/assistant/assistant.session-messages.ts) |
| `session_wait_for` | 条件接续 | 限主会话用户明确要求。等待按当前权限重查，唤醒不增加权限或自动续期。 | [条件接续](../main-conversation-continuity/continuations.md) |
| `session_wait`、`session_wait_cancel`、`session_schedule_create`、`session_schedule_manage` | 会话唤醒 | 保存目标会话与来源。唤醒重新解析环境，过期授权不复用。 | [assistant](../../../packages/server/src/modules/assistant/assistant.service.ts) |
| `suggest_development` | 开发方案 | 仅用于尚未绑定工作区的主会话。核实项目目录、受信状态、基准与所提议的工作区，用户接受后才绑定。 | [assistant](../../../packages/server/src/modules/assistant/assistant.direct.ts) |
| `user_skill` | 用户包 | 按版本快照执行，包副本、AW_WORK_DIR 和 AW_OUTPUT_DIR 各有归属。 | [skills](../../../packages/server/src/modules/skills/skill-runtime.ts) |
| `browser_readUrl`、`assistant_actBrowser`、`browser_open`、`browser_read`、`browser_screenshot`、`browser_tabs` | 网页、浏览器 | 读取 URL 按站点权限。动作按所属浏览器、页签、页面引用、接管状态。预览关联须校验具体实例。 | [assistant](../../../packages/server/src/modules/assistant/index.ts) |
| `process_document`、`analyze_image`、`read_attachment`、`read_sheet`、`query_sheet`、`run_excel_script`、`create_docx`、`create_xlsx`、`edit_xlsx`、`revise_docx` | 附件、办公和脚本 | 核对所属会话、附件、执行方案和输出文件。保留脚本审批、版本、脚本输入及覆盖规则。 | [assistant](../../../packages/server/src/modules/assistant/assistant.office.ts) |
| `list_files`、`reveal_file` | 会话文件 | 列出或定位会话产物与登记的本地文件范围。这里的 path 不是仓库相对路径。 | [assistant](../../../packages/server/src/modules/assistant/assistant.service.ts) |
| `memory_create`、`recall`、`open_page`、`open_form`、`show_chart`、`show_flowchart` | 会话或界面对象 | 记忆、回忆、导航、表单、图表各按原会话与业务对象。打开页面不改变工作区，表单提交重走真实操作校验。 | [assistant](../../../packages/server/src/modules/assistant/index.ts) |
| `settings_get`、`settings_update`、`system_environment`、`system_recheckEnvironment`、`system_runtime`、`system_restartRuntime`、`system_runtimeLogs`、`system_modelSlots`、`system_storage`、`system_cleanStorage`、`system_mcpTools`、`get_current_time`、`get_app_status` | 应用与环境 | 设置、系统运行时、工具清单、清理和时钟使用应用范围，维持原审批和敏感字段限制。 | [system](../../../packages/server/src/modules/system/index.ts) |
| `roles_list`、`roles_create`、`roles_update`、`workflows_list`、`workflows_get`、`workflows_versions`、`workflows_create`、`workflows_validate`、`workflows_update`、`workflows_delete`、`roles_delete` | 角色和工作流定义 | 以原有定义和版本为准，编辑不改变已启动任务的快照或提升当前角色。 | [workflows](../../../packages/server/src/modules/workflows/index.ts) |
| `insights_summary`、`insights_tasks` | 统计 | 按授权统计范围、时间和任务维度读取，不推导开发目录。 | [insights](../../../packages/server/src/modules/insights/index.ts) |
| `workbench_getDay`、`workbench_activity`、`workbench_listTodos`、`workbench_listNotes`、`workbench_listReports`、`workbench_getReport`、`workbench_listTemplates`、`workbench_search`、`workbench_appendJournal`、`workbench_upsertTodo`、`workbench_saveNote`、`workbench_saveReportDraft`、`workbench_upsertTemplate`、`workbench_finalizeReport`、`workbench_deleteTodo`、`workbench_deleteNote`、`workbench_deleteTemplate` | 个人工作台 | 主会话按个人范围读写 SQLite 工作志、待办、笔记、报告与模板。跨项目汇总不改工作区。已有笔记只允许明确追加，报告按本轮同范围取证自行归纳，应用填入原版本和实际来源，人工稿须单次确认，定稿后不可覆写，删除需确认。明日建议用真实待办 ID，明确安排仅限页面。显式选择的待办、笔记要核对接收项目与个人工作台权限，项目委派不能读取这些引用或调用工作台操作。 | [workbench](../../../packages/server/src/modules/workbench/workbench.service.ts) |

## D5. 怎样维护

- 开发时校验实际注册名称与策略清单双向差集、重复名及缺失处理器。新增工具需给出主目标、可能的第二目标、允许的来源与替代路径、授权、结果对应的业务对象。重命名同步检查原提示、历史卡和测试夹具。
- 独立登记直连、按需或兼容保留的依据。先定作用范围再决定曝光。应用工具可以暂时保留直连，未经验证的工作树操作不能因为直连就继续在错误目录执行。
- 验收时按目标类型抽取能观察到真实结果的动作，按操作变体加负例。清单本身只证明没有遗漏名字，无法证明业务执行正确。

### 正式任务统一适用的检查

任务详情、历史交付和已有附件读取原记录。任务、节点的实时差异与快照、预览、脚本、运行、人工批准和交付操作按任务 ID 复核工作树。参见 [正式任务的检出与交付](workspaces.md#正式任务的检出与交付)。
