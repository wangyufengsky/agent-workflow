# 05 · 开发计划

任务编号 `M<里程碑>-<序号>`。每个任务一个分支 + 一个 PR（可合并相邻小任务）。「完成标准」必须可验证。

## 角色助手与桌宠（W，2026-10-23 开始）

阶段设计与验收见 [32-companion-assistant.md](32-companion-assistant.md)。W0 设计、W1 双形象切换（默认原有光球）、W2 桌宠与生命周期、W3 同一助手对话、W4 碎碎念、W5 任务通知依次推进；W6 在功能完善后设计并替换原创角色与动画。当前使用 dsh-pet 鲸鱼素材作开发验证，保留作者来源与素材非商用说明。

## M0 · 工程骨架与技术验证（1 周）

> 状态：**已完成**（2026-10-19）。S1–S7 全部通过，结论见 [02-decisions.md](02-decisions.md) D29–D38 与 [12 §8](12-mcp-tools.md#8-opencode-1190-实测记录m0)。命令 `pnpm ci` 与 pnpm 内置命令重名，改为 `pnpm verify`。S7 未能在另一台 Mac 上验证，改为从 dmg 挂载的副本启动验证；未签名应用从网络下载后需在「系统设置 → 隐私与安全性」中放行。

### 工程骨架

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M0-01 | `git init`；pnpm workspace；目录结构按 03 §4；根 `tsconfig.base.json`（strict、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`）；Node 24 `engines` | `pnpm i` 成功；各包空 `index.ts` 可编译 |
| M0-02 | Biome 配置；dependency-cruiser 规则（03 §4.1）；`pnpm check` = tsc + biome + depcruise + `lint:css` | 故意违反一条依赖规则时 `pnpm check` 失败 |
| M0-03 | Vitest（单元 + 集成两套配置）；Playwright（浏览器模式 + Electron 模式）；`pnpm test` / `test:int` / `test:oc` / `e2e` / `test:live` | 各有一个示例测试通过 |
| M0-04 | electron-vite：main / preload / renderer；后端以 utilityProcess 启动并通过 MessagePort 握手；`pnpm dev` 一条命令启动 | 窗口显示后端返回的 `/system/health` |
| M0-05 | 本地 CI 脚本 `pnpm verify`（check + test + test:int + build）；git hooks（pre-commit：biome 格式化暂存文件） | 一条命令跑完 |

### 技术验证（结论写入 02-decisions，验证代码放 `spikes/`，结束后删除）

| # | 验证项 | 通过标准 | 不通过时 |
| --- | --- | --- | --- |
| S1 | opencode 插件 `tool.execute.before` 能为 MCP 工具注入 `sessionID` 到参数，MCP 服务端能收到 | 两个并发会话调用同一工具，服务端分别收到正确 sessionID | 采用 `attempt_token` 参数方案 |
| S2 | Electron 44 utilityProcess 内 `node:sqlite` 可用；Drizzle sqlite-proxy + drizzle-kit 迁移可用；WAL 并发读写 | 迁移执行、1 万行写入、读写并发无错 | better-sqlite3 + `@electron/rebuild` |
| S3 | `OPENCODE_CONFIG_CONTENT` 注入 remote MCP（带 headers）、agent、plugin 生效，且与用户全局配置合并；`--pure` 行为 | `/config` 返回注入内容；模型能调用 MCP 工具 | 改为写临时配置文件 + `OPENCODE_CONFIG` |
| S4 | 单个 `opencode serve` 通过 `directory` 参数在两个 worktree 并发运行会话，互不串目录 | 两会话各自只改自己目录 | 每 worktree 一个 opencode 进程（调整 D09） |
| S5 | 事件流：`/event` 的订阅范围（全局或按目录）、`message.part.updated`、`session.idle`、`session.error`、`permission.updated` 格式；权限回复接口；prompt 的 `agent`/`model`/`system` 字段 | 事件与接口行为记录成 `modules/opencode/README.md` | 适配层按实测调整 |
| S6 | 同一仓库并发 `git worktree add`、各 worktree 内并发提交、主仓库 merge | 用每仓库互斥锁后 50 次并发无 `index.lock` 错误 | — |
| S7 | electron-builder 打包：utilityProcess 入口、opencode 插件资源、迁移文件进包；未签名 .dmg 可在另一台 Mac 运行 | 安装后启动成功 | — |

## M1 · 基础层（1.5 周）

> 状态：**已完成**（2026-10-19）。与计划的差异：环境检测中的模型列表为占位（`ready` 暂不要求模型，M2-04 接入）；项目的远端绑定接口（`PUT/DELETE /projects/:id/hosting`）随 M4-05、删除时的活动任务检查随 M3-03 加入；命令面板为骨架（页面、切主题、切模式、`expose.palette` 中能直接执行的操作），M5-10 补全；主页「开始任务」与任务、需要你处理页面为占位，随 M3-11 实现。未引入 `fastify-type-provider-zod`（D39）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M1-01 | shared/enums、constants、errors（08 全部） | 枚举有 zod schema；错误码表含 HTTP 状态；单测覆盖 `STATUS_TONE` 完整性（每个状态都有映射） |
| M1-02 | shared/fsm：`defineMachine`、`transition`；8 张转换表（09）；`pnpm gen:fsm-docs` 生成 Mermaid 并校验文档 | 单测：每张表合法/非法转换各覆盖；文档校验脚本在不同步时失败 |
| M1-03 | shared/workflow：`PlanGraph` schema 与 `validatePlanGraph`（全部子码，含 `REQUIRED_STEP_ORDER`） | 单测覆盖每个子码 |
| M1-04a | 操作清单：`defineOperationContract`（shared）、`implement()` 与 Fastify 挂载、统一校验与错误映射、`GET /operations`；以 settings 作为第一个接入的模块 | 集成测试：操作挂载为路由；`risk`/`credentialFields` 缺失时类型报错；`expose.palette` 过滤正确 |
| M1-04 | server core：config、logger（pino）、db（连接、迁移、事务助手）、event-bus、AppError + Fastify 错误处理、令牌认证、zod type provider | 集成测试：未授权 401；校验失败 400 且 details 含 issues；未知异常 500 且日志有堆栈 |
| M1-05 | SSE：事件 id、回放缓冲、`resync` | 集成测试：断线带 Last-Event-ID 能补齐；超出缓冲收到 resync |
| M1-06 | credentials：main safeStorage ↔ utilityProcess MessagePort 加解密；开发环境明文适配器（仅 `NODE_ENV=development`） | 集成测试加解密往返；生产构建中不存在明文适配器代码路径 |
| M1-07 | settings 模块 + API | 未知 key 400；类型错误 400；变更发 `settings.updated` |
| M1-08 | system 模块：环境检测（git、opencode 路径与版本、模型列表占位） | 集成测试用伪造 PATH 覆盖 not_installed / version_mismatch |
| M1-09 | projects 模块 + API（含 checkCommand 推断、远端推断） | 集成测试用临时 Git 仓库；非仓库目录 400 |
| M1-10 | web 框架：路由、布局、导航配置（简单/专业）、API 客户端（类型来自 shared）、Query Provider、SSE 订阅 → 缓存更新 | 切换模式菜单即时变化 |
| M1-11 | 主题：tokens 迁移、四套主题、applyTheme、跟随系统、`base.css` 迁移、对比度单测、`lint:css` | 四主题切换无刷新；对比度测试通过 |
| M1-12 | 通用组件：Button、IconButton、StatusBadge、Panel、Tabs、Dialog、Drawer、Toast、EmptyState、Markdown 渲染、命令面板骨架 | 组件在四主题下的 E2E 截图走查 |
| M1-13 | 页面：引导页、项目列表/详情、设置（简单项） | E2E：引导 → 添加项目 → 切主题 |

## M2 · opencode 托管与 MCP（1.5 周）

> 状态：**已完成**（2026-10-19）。与计划的差异：执行 MCP 工具先接**调试尝试**（开发构建的调试入口，不属于任务，D40），任务 / 节点归属随 M3 加入；`attempts` 的 `task_id` / `node_id` / `role_id` 外键随 M3 的迁移加上；结束条件中「空闲且有未回答的阻塞问题」随 `ask_user`（M3-08）实现；`report_progress` 的进展记在活动尝试上（D41）；`RuntimeDTO` 不含活动会话数；`/system/runtime/logs` 随 M5-08；会话流暂不产生 `file_edit` 条目（编辑以工具调用出现）。`glm-5.3-flash-free` 免费额度用尽，`@opencode` 测试改用 `opencode/beam-free`（D42），bridge 插件测试是唯一调用模型的 `@opencode` 测试。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M2-01 | opencode runtime：查找二进制、版本检查、启动/停止/重启、stdout 解析地址、日志落盘、崩溃自动重启一次、运行时状态机 | 集成测试（真实 opencode，标记 `@opencode`）：启动到 ready；kill 进程后自动恢复 |
| M2-02 | 配置生成：MCP、agent（三个基础 agent + bash 预设）、plugin 路径 | 单测：按 `ai.bashPolicy` 生成的权限对象快照（这是允许快照的少数场景：配置对象本身就是产物） |
| M2-03 | opencode-plugin `agent-workflow-bridge`（按 S1 结论） | `@opencode` 集成测试：工具收到 sessionID |
| M2-04 | opencode client 封装：会话创建、prompt_async、abort、权限回复、provider 列表；事件订阅与解析为内部事件 | 仅封装用到的接口；类型来自 SDK 1.19.0 |
| M2-05 | 执行 MCP 服务：挂载 `/mcp/exec`、令牌、工具注册表（归属解析、类型授权、zod 校验、错误映射、hint） | 集成测试用 MCP SDK 客户端：未授权、未归属、类型不允许、参数错误各返回正确 code |
| M2-06 | attempts 模块：创建、状态机、超时、nudge、结束条件（12 §4.2） | 集成测试用 FakeOpencode 覆盖每个结束条件 |
| M2-07 | 会话流：事件 → JSONL 写入 → SSE `attempt.transcript`；transcript 分页 API | 集成测试：流式片段合并正确；分页 afterSeq 正确 |
| M2-08 | MCP 工具：`get_task_context`、`report_progress`、`submit_result`（先接调试节点） | — |
| M2-09 | 运行环境页（专业）+ 侧栏运行指示 + 调试入口（开发构建可见：对指定目录发起一次 execute 尝试） | 手动演示：看到实时会话流 |
| M2-10 | `FakeOpencode`：实现 client 接口，按脚本产生事件与 MCP 调用，供集成与 E2E 测试 | 能脚本化「编辑文件 → 调用 submit_result」「空闲不提交」「提问」「权限请求」「报错」 |

## M3 · 任务主链路·简单模式（2 周）

> 状态：**已完成**（2026-10-20）。与计划的差异：流程与角色只有读取与修改操作（`PUT` 对内置定义返回只读错误；复制与新建随 M5-05 / M5-06）；暂停 / 恢复、跳过节点、交付与「再改改」不在本里程碑（M4、M5）；任务与 inbox 列表不分页（`limit`）。新增决策 D43–D49；`NODE_ATTEMPTS_EXHAUSTED` 错误码；节点状态机允许 `waiting_input` 经 `attempt_failed` / `interrupted` 离开，尝试状态机允许 `starting` 时中止。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M3-01 | roles、workflows 模块；builtin 包（4 角色 5 流程 + 全部提示词）；首启同步与版本化 | 集成测试：内置定义变更产生新版本；内置只读 |
| M3-02 | worktrees 模块：创建/删除、分支命名、每仓库互斥锁、worktree 状态机 | 集成测试：并发创建 5 个任务的 worktree |
| M3-03 | tasks 模块：创建（检查点解析）、start、cancel、retry；任务状态机；task_events | 集成测试覆盖 09 §2 每条转换 |
| M3-04 | plans 模块：`submit_plan` 工具、校验、版本、确认、replan（同会话）、物化节点（`$PROJECT_CHECK` 替换）；fixed 流程模板直接生成计划 | 集成测试：非法计划返回 PLAN_INVALID 且模型修正后通过（FakeOpencode 脚本） |
| M3-05 | scheduler：事件驱动派发、全局与每任务并发上限、依赖满足、失败后停止派发、任务推导事件 | 单测（纯决策函数）+ 集成测试：3 任务 × 并行节点，上限生效 |
| M3-06 | nodes 模块：节点状态机、预算、retryFeedback、完成时自动提交 | 集成测试覆盖 09 §3 每条转换 |
| M3-07 | acceptance：command 检查（超时、输出截断保存）、ai_review（review 尝试 + `submit_review`） | 集成测试：命令失败 → 重试带反馈 → 第二次通过 |
| M3-08 | inbox 模块：question（`ask_user` 全部分支 + 回答回传会话）、permission（事件 → 条目 → 回复）、plan、failure、delivery；自动 dismiss | 集成测试覆盖 12 §6.7 表格每一行 |
| M3-09 | 重启恢复：interrupted 处理、调度恢复、waiting_input 保持 | 集成测试：模拟进程重启 |
| M3-10 | 结果汇总：review 时生成 `tasks.result`（diff 统计、检查结果、节点摘要合成） | — |
| M3-11 | 页面：主页（开始任务）、任务列表、任务页简单视图（各状态主区域）、进度画布（React Flow + elk）、节点抽屉三页签、结果卡（交付按钮先占位）、需要你处理（浮层 + 页面 + 各 kind 卡片） | E2E（FakeOpencode）：J1–J4（见 07 §5） |
| M3-12 | live 冒烟：真实 opencode + 示例仓库跑 `bugfix` 与 `feature` | `pnpm test:live` 通过（手动触发） |

## M4 · 交付与 Git（1.5 周）

> 状态：**已完成**（2026-10-20）。与计划的差异：Git 管理台的任意 ref 比较拆为 `/git/diff`（文件列表）与 `/git/diff/file`（单文件），步骤 diff 另有单文件接口；任务 diff 与结果卡相对任务分支与目标分支的 merge-base（解决冲突合入目标分支后不计入目标分支的改动）；本地合并在目标分支检出的工作区或临时 worktree 中进行，`deliver` 在冲突与失败时也返回任务 DTO（D52）；PR 推送到 `origin`，令牌经环境变量传给 git（D53）；diff 视图自写 + shiki，未引入 `@git-diff-view/react`（D54）；`lastDelivery` 只描述本轮待合并；worktree 路径按 git 的方式存为解析符号链接后的路径。新增错误码 `DELIVERY_TARGET_DIRTY`、`DELIVERY_INTERRUPTED`，枚举 `ChangeRequestReason`。顺带：规划与评审会话可不经询问运行项目检查命令（D51）。托管平台的 live 测试在提供令牌与仓库的环境变量时才验证真实令牌与创建 PR（07 §6）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M4-01 | git 模块：status、branches、log、show、diff、tree、file、fetch 的解析器 | 单测：解析器用真实 git 输出样本；集成测试用临时仓库 |
| M4-02 | 任务 diff API（文件列表 + 单文件）、节点 diff | — |
| M4-03 | delivery：squash / merge / rebase 本地合并、主工作区保护、冲突检测与 abort、成功后清理 | 集成测试：三种策略；冲突；主工作区在目标分支且脏时拒绝 |
| M4-04 | 冲突交给 AI：`request-changes(conflict)` → 后端预合并 → `resolve_conflict` 节点 → 完成时提交合并 | 集成测试（FakeOpencode 修改冲突文件） |
| M4-05 | hosting：`GitHostingProvider`、GitHub、GitLab（含自建 baseUrl）、令牌验证、推送、建 PR/MR | 集成测试用 HTTP 录制/本地假服务（仅这两个外部 API 允许假实现）；live 测试真实仓库 |
| M4-06 | 「让 AI 再改改」：revise 节点 | 集成测试 |
| M4-07 | 界面：diff 组件（文件树 + unified/split + shiki）、结果卡交付交互、冲突交互、项目远端绑定表单 | E2E：J5、J6 |
| M4-08 | Git 管理台（专业）：仓库浏览、分支、提交与 diff、worktree 总览与清理 | E2E 冒烟 |

## M5 · 专业模式（2 周）

> 状态：**已完成**（2026-10-20）。与计划的差异与补充：暂停调整只能改动 / 删除 `pending`、`ready` 的节点，确认后按 key 重新物化（就地改写，保留尝试历史；新事件 `deps_unmet` 让多了未完成依赖的 `ready` 节点回到 `pending`），任务保持暂停，`resume` 时未确认的草稿被取代（D55）；计划画布与后端共用 `planEditRules` + `validatePlanGraph` + `lockedChanges`，依赖也可在步骤面板勾选（D56）；`plan_review` 中用户编辑的草稿取代 AI 草稿，「需要你处理」中的确认确认当前草稿。流程与角色的复制、新建、删除随 M5-05 / M5-06：删除由 tasks 模块实现，被任务用过的流程版本保留但不再列出，用过的角色不能删除（D57）；流程定义校验 `validateWorkflowDefinition`（08 §5.4）编辑器与后端共用；新增错误码 `WORKFLOW_ALREADY_EXISTS`、`ROLE_ALREADY_EXISTS`、`DB_CONNECTION_ALREADY_EXISTS`。数据库只读查询另外拒绝可执行注释、`INTO` 与加锁子句，每次访问单独连接（D58）；集成测试用 Docker 中的 MySQL 8.4（`test/helpers/mysql.ts`，`pnpm verify` 需要本机 Docker，镜像先 `docker pull mysql:8.4`）；项目详情加 `dbConnectionIds`，`PUT /projects/:id/db-connections` 由 projects 模块实现。M5-08 新增 `GET /system/runtime/logs` 与 `GET /mcp/tools` 两个操作。M5-10 复核操作标注：`inbox.resolve` 改为 critical、`system.recheckEnvironment` 改为 write（D59），`tasks.create` 进入命令面板（打开主页表单）。任务页的专业视图也可在简单模式下用「显示详细信息」临时打开，完整步骤页两种模式都能访问（D60）。M3 推迟的任务与 inbox 列表分页随本里程碑完成（游标分页，任务页与「需要你处理」页「加载更多」）。E2E 新增 J7、J8、步骤操作冒烟、⌘K 冒烟与「简单模式打开专业页面」。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M5-01 | 计划编辑画布：增删节点、连线、字段面板、前端实时校验（shared 校验函数）、保存草稿、确认 | E2E：J7 |
| M5-02 | 暂停调整：pause/resume、只改未开始节点、确认新版本后重新物化 | 集成测试：编辑已开始节点 409 |
| M5-03 | 节点操作：重跑、跳过、中止、人工验收（accept_each_node） | 集成测试 + E2E 冒烟 |
| M5-04 | 完整节点详情页：尝试切换、完整工具输入输出、思考、tokens/成本 | — |
| M5-05 | 流程编排器：列表、复制内置、编辑（fixed 用画布组件；ai 编辑指引/角色/必经步骤）、检查点、默认验收、校验、版本 | E2E：J8 |
| M5-06 | 角色管理：列表、复制、编辑提示词与模型（模型下拉来自 opencode provider 列表） | — |
| M5-07 | 数据库：连接 CRUD、测试连接、schema 浏览、项目关联；`db_list_connections` / `db_describe` / `db_query` 工具 | 集成测试用 docker MySQL：只读拒绝写语句、超时、截断 |
| M5-08 | MCP 工具页、运行环境日志页、设置专业项 | — |
| M5-09 | 开始任务的更多选项（检查点、基线分支、标题、保存草稿） | — |
| M5-10 | ⌘K 命令面板：导航 + 搜索 + `expose.palette` 操作；核对全部操作的 `risk` / `credentialFields` 标注 | E2E 冒烟：⌘K 切换主题、打开任务；单测：所有含凭据的操作都声明了 credentialFields |

## M6 · 打磨与发布（1 周）

> 状态：**已完成**（2026-10-21），验收报告见 [16-acceptance-v1.0.md](16-acceptance-v1.0.md)。M6-01：走查即 E2E J9（`walkthrough.browser.spec.ts`），四套主题 × 两种模式 39 个页面状态，自动检查 axe `color-contrast` 与横向溢出，截图写到不提交的 `screenshots/walkthrough/`；找出并修复品牌按钮与 `muted` 文字在悬停 / 选中底色上的对比度（主题单测随之扩大），以及若干界面问题；新增依赖 `@axe-core/playwright`。M6-02：`pnpm perf` 实测（生产构建前端 + FakeOpencode），画布 60 fps；5 MB 会话流首屏 1215 → 52 ms（只解析本页的行、先显示第一页、实时行另存合并，`TranscriptPage.hasMore`）；10 并发任务时实时会话流的任务页 48.6 → 54.2 fps。M6-03：`ERROR_COPY` 为 `Record<ErrorCode, string>` 并有单测，前端不再有「通用文案 + 码」的回退。M6-04：图标、设置页「关于」与 macOS 关于面板、版本 1.0.0、`GET /system/health` 进入 11；未签名 dmg，「干净 Mac」以 dmg 挂载副本 + 全新用户数据目录替代（16 §1）。M6-05：J10 用真实 opencode 与免费模型（生产包中没有 FakeOpencode），取代原先的启动冒烟；live 新增 Java + Maven 示例 `java-inventory` 与 `workflows.live.test.ts`，五个内置流程各跑一次；live 用推断的检查命令；只读白名单加入 `echo` 等（D61），只读角色执行的步骤（代码审查）也放行项目检查命令；只读规则收回 `find -exec` / `-delete`、重定向、`rg --pre`、`git --output` 等写入或执行的写法（D63）；调用模型的测试默认模型改为 `opencode-go/deepseek-v4.1-flash`（D62），beam-free 的结果一并保留在 16。M6-06 另新增「三任务并发合并」E2E 与 MCP 纠错 live 测试。托管平台真实令牌、真正的干净 Mac、截图逐张走查、签名与发布需要用户完成；走查测试的一次偶发失败根因未查明，列为未解决的已知问题（16）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| M6-01 | 四主题 × 全部页面走查（Playwright 截图集，人工检查） | 无对比度与溢出问题 |
| M6-02 | 性能：20 节点计划画布、单会话流 5 MB、10 个并发任务 | 画布交互流畅（> 50fps）；会话流首屏 < 300ms；UI 无卡顿 |
| M6-03 | 错误文案全覆盖：每个错误码都有 `copy/errors.ts` 条目 | 单测校验错误码表与文案表键一致 |
| M6-04 | 打包 .dmg（arm64）、应用图标、关于页、版本号；签名与公证（如有证书） | 干净 Mac 上验收标准 1 |
| M6-05 | E2E 全集（Electron 模式）+ live 测试全集 | 全部通过 |
| M6-06 | 按 01 §5 逐条验收，写验收报告 | 9 条全部通过 |
| M6-07 | 文档收尾：README（安装、开发、架构入口）、各文档与代码同步检查 | — |

## v1.1 · 应用助手（约 2 周，v1.0 发布后）

> 状态：**已完成**（2026-10-21，PR #9）。设计与实现见 [15-assistant.md](15-assistant.md)（§9 为实现结构与测试）。与设计的差异与补充：按保守方案收紧了助手能用的操作（D65，**待用户确认**）：工具按界面模式过滤、`settings.update` 的 `assistant.alwaysAllow` 与 `opencode.binaryPath` 不进入助手 schema（契约新增可选字段 `assistantOmit`）、凭据必填的操作（`databases.create`、`projects.setHosting`）只能 `open_form`；第一批操作中缺少的数据库只读查询补为新操作 `databases.query`；助手面板自己的操作 `expose.assistant = false`。确认先转为 `confirmed` 再执行（防止重复执行），会话忙时结果在本轮结束后送达；助手会话的权限询问在面板中以卡片回复（不进「需要你处理」）；助手写入对话文件目录的文件以新会话流条目 `attachment` 出现，确认卡片为 `confirmation` 条目。执行 MCP 的 Streamable HTTP 挂载移到 `core/http/mcp-endpoint.ts`，会话流存储按主体泛化，两者由助手复用。各 agent 的权限 deny 另一套 MCP 的工具。前端：面板为外壳第三列；对话状态只以 SSE 为准（发送响应可能晚于「本轮结束」事件）。live 冒烟（`opencode-go/deepseek-v4.1-flash`）：调用 `get_current_time` 与 `projects_list`，回复「明天是 2026 年 10 月 22 日（星期四）」与项目名。未验证：opencode 是否每次会话重新读取 MCP 工具列表（15 §3）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| A-01 | 契约：枚举（确认状态、助手工具名、页面、表单）、常量（助手目录、工具前缀、标题长度）、错误码、确认状态机、助手操作与 DTO、SSE 事件、会话流新增 `confirmation` / `attachment` 两种条目；08 / 09 / 10 / 11 同步 | 单测：确认状态机合法 / 非法转换；`pnpm gen:fsm-docs --check` 通过；助手自己的操作 `expose.assistant = false` |
| A-02 | 存储：迁移新增 `assistant_conversations`、`assistant_confirmations`；assistant 模块的对话增删查；消息流 JSONL `assistant/conversations/<id>.jsonl` | 集成测试：新建 → 列表 → 读消息流分页；删除对话同时删除其确认、JSONL 与 `files/<id>/` |
| A-03 | `aw-assistant` agent：注入配置（agent、助手 MCP server、两套 MCP 工具在对方 agent 中 deny）、bridge 插件同时给 `agent-workflow-app_` 工具注入会话 id；会话 `directory = <数据目录>/assistant/`、`external_directory: deny`、bash 用不带检查命令的只读规则、`question: deny`；每轮 `system` 注入时间与时区、界面模式、当前页面与选中对象；对话忙碌状态、会话事件 → 消息流、对话中的权限请求 | 单测：配置快照；集成测试（FakeOpencode）：发送消息时会话的目录、agent、规则与 `system` 内容正确（含选中任务的编号与标题），忙碌时再发返回 `ASSISTANT_BUSY`，权限请求在对话中回复后会话继续；`@opencode` 测试：注入后 `aw-assistant` 与 `agent-workflow-app` 在 opencode 中可见且 MCP 已连接 |
| A-04 | 助手 MCP `/mcp/assistant`（独立令牌）：从操作清单生成工具（`expose.assistant`、按界面模式过滤、名称 `.` → `_`、剔除凭据字段、凭据字段必填的操作不生成）；会话归属；风险拦截：read 直接执行，write 需确认（`assistant.alwaysAllow` 中的直接执行），critical 每次确认；确认 / 取消后由后端执行并把结果作为下一条消息发回同一会话（会话忙时等空闲再发）；助手不能修改 `assistant.alwaysAllow` 与 `opencode.binaryPath`（D65） | 集成测试（MCP SDK 客户端 + FakeOpencode）：read 直接返回结果；write → `needs_confirmation` → 确认后操作生效且会话收到结果消息；write 在总是允许中时直接执行；critical 不能设为总是允许（400）且总是允许列表中的 critical 仍需确认；取消后会话收到取消消息；工具 schema 中没有 `password` / `token`；未归属的会话（执行会话）调用返回 `MCP_CONVERSATION_UNRESOLVED` |
| A-05 | 助手专用工具：`get_current_time`、`get_app_status`、`open_page`、`open_form`（凭据字段不在 schema 中，预填凭据被拒绝）、`list_files`、`reveal_file`（路径限定在对话的 `files/<id>/`）；补齐第一批操作中缺的数据库只读查询 `databases.query` | 集成测试：时间与时区正确（FakeClock）；`open_page` / `open_form` / `reveal_file` 推送对应 SSE 事件；`open_form` 带 `password` 返回 `VALIDATION_FAILED`；`reveal_file` 越界路径返回 `VALIDATION_FAILED`；`databases.query` 拒绝写语句（Docker MySQL） |
| A-06 | 界面：⌘J 侧边面板（对话列表新建 / 切换 / 删除、消息流、工具调用折叠一行、确认卡片、权限卡片、文件附件卡片、`⌘↵` 发送、`Esc` 收起）；`open_page` / `open_form` 在面板旁导航（面板保持打开），表单预填非敏感字段；`reveal_file` 经 preload 在 Finder 中显示 | E2E 冒烟：⌘J 打开面板、发送消息、显示回复；`open_page` 后页面跳转且面板仍打开 |
| A-07 | 主页顶部助手输入框（回车打开面板并开始新对话，与结构化「开始任务」并存）；设置页「助手」分组：查看与撤销「总是允许」 | E2E：主页输入 → 面板中出现新对话；卡片上「总是允许」后设置页列出该操作，撤销后消失 |
| A-08 | E2E（FakeOpencode）：对助手说开始任务 → 确认卡片 → 任务运行；四主题走查加入助手面板 | `pnpm e2e` 通过，走查截图含助手面板 |
| A-09 | live 冒烟（真实 opencode + 默认模型 `TEST_MODEL`）：让助手查明天的日期、列出项目 | `live/assistant.live.test.ts` 通过：回复包含明天的日期与示例项目名，会话中调用了 `get_current_time` 与 `projects_list` |
| A-10 | 文档收尾：15 与实现对齐、03 / 12 / 14 中的助手部分、本节状态段 | 文档与代码一致；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.1 · 知识问答

> 状态：K-01…K-11 **已完成**（2026-10-21，PR #12）；K-12…K-15（流式回答与模型选择，用户 2026-10-22 确认 D67 / D69 后）**已完成**（PR #13）：live（`deepseek-v4.1-flash`）三次通过，回答先以正文流式写出、与提交的回答一致（首次模型直接提交、没有草稿，首条消息改为写明两步顺序后正常）。设计见 [18-knowledge.md](18-knowledge.md)；需要用户拍板的取舍为 D67–D69（**待用户确认**），实现按保守方案：对话固定项目、资料范围与模型（默认模型），续问沿用同一 opencode 会话；回答在引用校验通过后一次出现；研究员不提问；提问与续问为 read（用户确认），助手提问后异步收到回答（K-11）；研究不计入调度并发。与设计的补充：尝试接受调用方预先给定的 id（轮次行与尝试行在同一同步段写入，会话最早的 MCP 调用也找得到这一轮）；会话级规则改为选项对象 `{ checkCommands, web }`；对话 DTO 带项目的 `repoPath`（研究过程中的路径相对它显示）；FakeOpencode 新增 `tool` 步骤（只读的原生工具调用）。live（`opencode-go/deepseek-v4.1-flash`，`ts-stats`）：一次通过，约 111 秒，3 处引用（`src/stats.ts` 第 8–13 行、测试与 README），没有权限请求；模型先试了 `get_task_context`（被拒绝），研究员协议提示词随后写明任务工具不可用。发现但未处理：`tasks.changes.int.test.ts` 的冲突用例在整套集成测试并发时偶发 5 秒超时，基线分支同样出现（单独运行 1.5 秒通过）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| K-01 | 契约：枚举（`KnowledgeTurnStatus`、`CitationType`、`KnowledgeSourceKind`、`CitationProblemCode`、`AttemptKind.research`、`SessionAgent`、`McpToolName.SubmitAnswer`、`knowledge.updated` 事件）、常量与限制值、错误码、`citationMarkers` / `classifySource`、DTO、`submit_answer` schema、知识操作契约；08 / 10 / 11 / 12 同步 | 单测：`citationMarkers`（链接、代码块、行内代码不算）、`classifySource`、`knowledgeTurnStatusOf`；`STATUS_TONE` 覆盖新状态；`ERROR_COPY` 覆盖新错误码；知识操作的风险与暴露标注 |
| K-02 | 存储：迁移 `0009_knowledge`（两张表）；repo；尝试模块支持预先给定 id、`research` 会话流目录 `runs/knowledge/`、按 id 删除尝试及其会话流 | 集成测试：新建对话 → 列表 → 详情；删除对话同时删除轮次、尝试与会话流文件 |
| K-03 | `aw-researcher` agent（配置注入：edit / question / webfetch / websearch / task deny，助手工具 deny）；会话级规则：`readonlyBashRules()` + 网络开关；尝试的 `agent` 扩为 `SessionAgent`；提示词 `protocol-research.md`、`start-research.md`、`research-followup.md` | 单测：配置快照；会话规则（开关关：无 web allow；开：两条 allow 在最后）；`@opencode`：注入后 `aw-researcher` 可见 |
| K-04 | knowledge 服务：提问（`ask`）、续问（同一会话 `continueSession`）、停止、删除、列表（搜索、项目、游标分页）、详情（`awaitingInput`）；尝试结束的反应与 `knowledge.updated`；删除项目时检查研究中的对话并级联 | 集成测试（FakeOpencode）：会话目录为项目仓库、agent 与规则正确；续问发到同一 opencode 会话；研究中续问 / 删除返回 `KNOWLEDGE_CONVERSATION_BUSY`；停止 → `stopped`；未提交 → 提醒 → `failed`；删除项目时研究中拒绝 |
| K-05 | `submit_answer` 工具与引用校验（路径越界含 `..` / 符号链接 / `.git`、文件不存在、行号越界、区间过长、来源不在范围、未知连接、非只读 SQL、未知标注、未用引用），一次返回全部问题 + hint；数据库工具支持 `research` 尝试 | 集成测试（MCP SDK 客户端）：每个子码一次且带 hint；修正后重提成功、轮次 `answered`、`excerpt` 正确；`research` 调用 `submit_result` / `ask_user` 为 `MCP_TOOL_NOT_ALLOWED`；范围不含数据库时 `db_list_connections` 为空 |
| K-06 | 原文读取 `knowledge.citation`：文件窗口与 `changed`、读取时再检查路径、数据库只读重新执行、网页 | 集成测试：窗口与高亮区间正确；改动后 `changed`；删除文件后 `KNOWLEDGE_SOURCE_UNAVAILABLE`；编号越界 `KNOWLEDGE_CITATION_NOT_FOUND`；数据库引用返回行（Docker MySQL） |
| K-07 | 界面：`/knowledge` 首屏（项目、输入框、资料来源弹层与网络开关、示例问题）、对话（研究过程卡与阶段推导、回答与引用上标、引用卡、停止 / 重新提问、等待你允许）、原文面板（推入、高亮、上一处 / 下一处、`Esc`）、专业视图（会话流、模型与用量）；侧栏菜单；四套主题 | 单测：`researchSteps`；E2E 冒烟见 K-09 |
| K-08 | 界面：`/knowledge/history` 对话记录（搜索、项目筛选、今天 / 昨天 / 更早分组、摘要与状态、加载更多、删除确认、空与错误态） | E2E 见 K-09 |
| K-09 | E2E（FakeOpencode）：J12「提问 → 研究过程 → 带引用的回答 → 点击引用看原文 → 续问 → 对话记录」；J9 走查加入知识问答 | `pnpm e2e` 通过，走查截图含知识问答首屏、回答 + 原文面板、对话记录 |
| K-10 | live（真实 opencode + `TEST_MODEL`）：对 `ts-stats` 提有确定答案的问题；文档收尾（03、07、14、本节状态段） | `live/knowledge.live.test.ts` 通过：回答带有效引用且指向正确的文件；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |
| K-11 | 应用助手调用知识问答（18 §4a）：提问与续问为 read 并声明 `produces: knowledge_conversation`；工具立即返回 `researching`，这一轮结束后带引用的回答（或错误）与导航卡片作为下一条消息发回助手会话；助手面板中的应用内链接（引用、对话页）在面板旁打开；`AssistantPage` 加入知识问答页面 | 集成测试：立即返回 `researching`、回答消息含引用与链接、导航卡片、失败路径；E2E J13 |
| K-12 | 契约：`ask` / `followUp` 的可选 `model`；轮次 DTO 与列表摘要的 `model`；常量 `KNOWLEDGE_DRAFT_FLUSH_CHARS`（D104 起删除，所有尝试按 32 个字符写增量行）；`answerDraft(entries)`；02 D67 / D69 确认 | 单测：`answerDraft`（工具调用之间的说明不算草稿、`submit_answer` 之后不截断） |
| K-13 | 后端：研究尝试的流式正文按 `KNOWLEDGE_DRAFT_FLUSH_CHARS` 写会话流；每一轮按请求的模型（或 `ai.defaultModel`）发起，续问可换模型（`continueSession` 带模型）；研究员协议提示词改为先写正文再提交 | 集成测试：草稿在提交前以细粒度出现在会话流中、提交后轮次 `answered` 且回答为提交的正文；校验失败后仍在研究、草稿保留；停止后草稿保留；两轮不同模型各自记录并随消息发送 |
| K-14 | 界面：草稿流式显示、编号「待核对」不可点击、校验通过后替换为可点击引用、停止时「已停止，引用未核对」；输入框角落的模型选择（首屏与续问），每一轮与对话记录显示模型 | 单测见 K-12；E2E 见 K-15 |
| K-15 | E2E：正文流式出现、编号先待核对后可点击、换模型续问后对话与对话记录显示对应模型；live：默认模型一次流式问答冒烟 | `pnpm e2e`、`pnpm test:oc` 通过；live 通过 |

## v1.1 · Windows 与 Linux

> 状态：**已完成**（2026-10-21，PR #10）。设计见 [17-cross-platform.md](17-cross-platform.md)，决策 D71–D76。验收：三平台 CI（`.github/workflows/ci.yml`）全绿 + 本机 macOS `pnpm verify`、`pnpm e2e`、`pnpm test:oc`、`pnpm e2e:smoke`；Windows 与 Linux 真机安装与首次引导由用户完成（17 §5）。与计划的差异：`.cmd` 启动与结束进程树用 execa 10 自带的能力（不自写）；浏览器 E2E 改由后端托管构建出的前端（Vite 开发服务器的 HMR 断线重载是 M6 遗留偶发失败的根因，17 §4.1）；合并 main 时把应用助手与知识问答纳入排查（17 §3.9、§3.10）。顺带修复的根因缺陷：冲突预合并缺少提交者身份、知识引用对 CRLF 文件带 `\r`、研究过程在 Windows 上显示绝对路径、助手确认卡片与对话状态在首次读取进行中到达时丢失。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| X-01 | 设计文档 17、任务拆分、决策 D71–D76；仓库 `.gitattributes`（`* text=auto eol=lf`） | 文档评审通过；Windows 检出后 `pnpm check` 不因换行失败 |
| X-02 | 后端平台模块 `core/platform.ts`：`envValue`（Windows 不区分大小写）、`pathDirs`、`homeDir`、`findExecutable`（`.exe` / `.cmd`）、`fromGitPath`、`gitPlatformArgs`、`gitBashOf`；`.cmd` 的启动与结束进程树用 execa 10 自带的能力（Windows 命令解析、`killDescendants`）；业务代码不出现 `process.platform` | 单测覆盖纯函数（以 `path.win32` / `path.posix` 参数化，不依赖运行平台）；`grep process.platform packages/server/src` 只有该文件 |
| X-03 | opencode 查找与托管：Windows 上 `opencode.exe` / `opencode.cmd`、`%USERPROFILE%\.opencode\bin`；停止与重启时结束进程树；应用退出时 main 请后端先停止 opencode（`backend.shutdown`） | 系统集成测试（伪造 PATH 与主目录）在三平台通过：未安装、版本不符、PATH 中找到、主目录中找到、设置路径优先 |
| X-04 | Windows 上 opencode 的 shell 固定为 Git Bash（注入配置 `shell`）；找不到 Git Bash 时 Git 检测未就绪、opencode 不启动 | 配置快照含 / 不含 `shell` 两种；17 §3.3 写明依据（opencode 1.19.0 源码） |
| X-05 | 检查命令：POSIX shell（Windows 上 Git Bash）、注入时钟计时、超时与中止结束进程树 | 集成测试：超时（FakeClock）与中止都结束命令且结果为未通过；三平台 CI 通过 |
| X-06 | git：读取路径的入口规范化（`readRepoRoot`、`listWorktrees`）；Windows 上 `core.longpaths` | 项目、worktree、交付、Git 管理台的集成测试在 Windows CI 上通过（不改断言） |
| X-07 | 凭据：Linux 上 `basic_text` / `unknown` 后端视为不可用；credential port 新增 `status`；`EnvironmentDTO.credentials`；引导页「凭据存储」警告项 | 单测：后端名称 → 可用性；集成测试：环境检测报告凭据可用性；E2E 引导页不受影响 |
| X-08 | 引导页与文案按平台：`EnvironmentDTO.platform`、安装命令、opencode 路径示例、设置说明；快捷键显示 ⌘ / Ctrl | 每个平台都有文案（`satisfies Record<Platform, …>`，由类型检查保证）；浏览器 E2E 在三平台通过 |
| X-09 | 打包：electron-builder 增加 win nsis x64、linux AppImage + deb x64、`icon.png`、维护者与可执行文件名；`pnpm dist` 构建当前平台 | CI 在 windows 与 ubuntu 上打出安装包并上传 artifact |
| X-10 | CI：GitHub Actions 三平台矩阵（verify 各步骤、浏览器 E2E、Electron 启动冒烟，Linux 用 xvfb）；数据库集成测试只在 ubuntu 运行并写明原因 | 三平台全绿 |
| X-11 | 文档收尾：03 §7 数据目录、11 环境接口、07 CI 与 Electron 冒烟、14 引导页、README 各平台安装、本节状态 | 文档与代码一致 |
| X-12（D228，PR #168） | 恢复 Windows x64：ripgrep 的 Windows zip 校验与 rg.exe、Windows CI 矩阵、NSIS 安装后冒烟、v1.4.37-beta.1 未签名测试版 | 自动化测试与 CI 通过后以 prerelease 发布；真机模型任务验收范围单独注明 |
| X-13（2026-11-05 用户要求） | 为 main 增加与 qq-agents 对应的保护，按本仓库测试配置 Linux x64 PR 自动检查（17 §4.1）；全平台打包 CI 保留手动 | PR 上全部自动检查实际通过后合并工作流，再启用绑定 GitHub Actions 的 `PR checks`、最新分支、讨论解决、管理员约束、禁止强推与删除；读取设置复核 |

X-12 已完成（2026-10-30）：Windows x64 未签名测试版 v1.4.37-beta.1，跨平台 CI 31/31 通过；发布与验证记录见 [04 §5.2p](04-project-plan.md)。

## v1.1 · 质量与用量

> 状态：**已完成**（2026-10-21，PR #17）。设计见 [19-insights.md](19-insights.md)；决策 D79（只统计 tokens，不统计成本）与 D80（自写柱状图）用户已确认。验收：本机 macOS `pnpm verify`、`pnpm e2e`（含 J16 与走查 J9）、`pnpm test:oc` 通过；性能实测见 19 §5。与计划的差异：用户确认后去掉了成本（原设计按 opencode 报告的美元成本统计，并把未报价格的用量标为「未计价」）；趋势图为 HTML/CSS 柱状图；两种模式默认都看本周。顺带修复的根因缺陷：FakeOpencode 的 `abort()` 同步生效，提交结果那一步的用量永远报不上来（opencode 在工具结果之后紧接着发 step-finish，早于我们的中止请求）；跳过午夜的夏令时时区（哈瓦那）一天的起点算到了前一天（PR #17 评审）。恢复工作台、快照评审、历史归档不做见 D77。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| I-01 | 设计文档 19、任务拆分、决策 D79–D80；14 路由表、11 API、10 索引、08 枚举与常量、07 E2E 旅程同步 | 文档评审通过 |
| I-02 | shared：`InsightsPeriod` / `InsightsDimension` / `InsightsFailureKind` / `InsightsDrill`、`INSIGHTS_MAX_DAYS`、`AssistantPage.Insights`；契约 `insightsQuerySchema`、`InsightsSummaryDTO`、`InsightsTaskDTO`；操作 `insights.summary`、`insights.tasks`（read、`mode = simple`、`expose.assistant = true`） | `pnpm check` 通过；操作标题文案完整（已有单测） |
| I-03 | 后端纯函数：`insights.period.ts`（时间段 → 日期与区间、时刻 → 日期，时区参数化）、`insights.aggregate.ts`（19 §2 全部口径） | 单测：五种时间段与校验、跨时区归日、夏令时；空数据、没有用量的尝试、中断不计、失败原因、按假设的提问、中位数、拆分空键 |
| I-04 | 后端：迁移 `0010_insights`（`attempts(started_at)`、`inbox_items(created_at)`）；`insights.repo.ts`（按区间与按任务 id 批量查询）、service、operations、装配；FakeOpencode 新增 `usage` 步骤（本回合报告的 tokens） | 集成测试：真实流程（首次通过、检查失败后重试且有一次提问、取消、知识问答）后两个操作的数字；`custom` 缺日期 400；性能实测数字记入 19 §5 |
| I-05 | 助手：`open_page` 的 `insights` 页面；助手可调用 `insights_summary` | 集成测试：助手会话调用 `insights_summary { period: 'week' }` 直接返回用量 |
| I-06 | 界面：路由 `/insights`、导航（两种模式）、图标 `chart`；简单视图三张卡；专业视图工具条、用量卡、自写 HTML/CSS 的 tokens 柱状趋势图（令牌着色）、拆分标签页、质量卡、失败原因、任务明细与钻取（`?period&from&to&drill&key`） | 单测：钻取过滤；四主题 `lint:css` 通过 |
| I-07 | E2E J16 `task-insights.browser.spec.ts`：造任务后简单与专业视图的数字、钻取到任务页、四主题切换；走查 J9 包含该页 | `pnpm e2e` 通过 |
| I-08 | 收尾：本节状态、`pnpm verify`、`pnpm e2e`、`pnpm test:oc` | 三条命令通过 |

## v1.1 · 固定模板批量任务

> 状态：B-01…B-10 **已完成**（2026-10-21，PR #19）。设计见 [20-batch-tasks.md](20-batch-tasks.md)，决策 D85（批次的边界）、D86（批量交付），其中子任务不确认计划、目标为任意文本且上限 20、批量交付不支持 PR 三项按保守方案实现，用户 2026-10-22 确认。与设计的补充：批次摘要用 `ended`（终态任务数）而不是布尔的「已结束」，进度条与「已全部结束」都由它得出；任务服务新增 `summariesOf(ids)` 与 `lastDelivery(id)` 供批次读取；助手面板的导航卡片显示批次进度。未做：助手页面类型 `AssistantPage` 没有加入批量页面（用户在批量视图中提问时助手视为未知页面，20 §8）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| B-01 | 设计文档 20、任务拆分、决策 D85 / D86 | 文档评审通过 |
| B-02 | 契约：`EntityKind.Batch`、`BatchDeliveryOutcome`、常量（`BATCH_TARGET_PLACEHOLDER`、`BATCH_KEY_PREFIX`、`BATCH_TARGETS_MAX`、`BATCH_TARGET_MAX_CHARS`）、错误码 `BATCH_NOT_FOUND`、`renderBatchRequirement` / `batchCounts` / `isBatchDeliverable`、批次 schema 与 DTO、四个操作契约（`batches.create` 为 write 并声明 `produces`，`batches.deliver` 为 critical）；08 / 10 / 11 同步 | 单测：三个函数；创建请求 schema 拒绝无占位符、重复目标、换行目标、替换后超长的需求；`ERROR_COPY` 覆盖新错误码；操作风险与 `produces` 标注 |
| B-03 | 存储：迁移 `0011_batches`（`batches`、`batch_tasks`）；batches 模块的 repo（插入、按 id 读、分页列表、子任务关联） | 集成测试见 B-04；删除项目后批次随之消失 |
| B-04 | 批次服务：创建（只用固定流程、分支检查一次、一个事务写入批次与全部子任务草稿、提交后依次开始；任务创建拆为「检查」与「写入草稿」两步）、详情（子任务摘要与本轮交付）、列表（汇总计数、游标分页） | 集成测试（FakeOpencode + 真实 Git）：创建 3 个目标的批次后各子任务各自有分支与 worktree、各自跑完到待合并、需求为模板替换结果、计划不需确认；AI 规划流程 400 `VALIDATION_FAILED`；不存在的批次 404 `BATCH_NOT_FOUND`；删除项目级联删除批次 |
| B-05 | 批量交付：按目标顺序逐个 `tasks.deliver`（代码流程用本地合并策略，默认 `delivery.defaultStrategy`；报告流程 `report_only`），冲突 / 失败 / 合并前检查不通过的任务停下并记录原因，其余继续；返回每个任务的结果 | 集成测试：三个任务中一个与主分支冲突，另外两个合并成功（主分支有两次提交）、冲突的留在 `review` 且 `lastDelivery.status = conflict`，再次批量交付不包含它；报告流程（`code_review`）批量「完成」 |
| B-06 | 助手：`batches.create` 经确认后创建并出现批次导航卡片；`entity-routes.ts` 加入批次 | 集成测试（MCP SDK 客户端）：`batches_create` → `needs_confirmation` → 确认后批次存在、对话消息流有 `entity_ref`（kind `batch`） |
| B-07 | 界面：新建批量任务页（项目、固定流程、需求模板与默认模板、目录树勾选 / 按行输入、预览、⌘↵ 创建）；主页流程卡片「批量」；流程页「批量运行」 | 单测：目标文本解析（空行、首尾空白）；E2E 见 B-09 |
| B-08 | 界面：批量视图（进度汇总、逐个状态与进展、冲突 / 失败标注、合并全部待合并的 + 确认对话框、结果提示）、批量任务列表 `/batches`、主页「批量任务」区、任务列表入口；四套主题 | E2E 见 B-09；走查截图含新建页与批量视图 |
| B-09 | E2E（FakeOpencode）：J17 主页「补单元测试」的「批量」→ 选 3 个目录 → 创建 → 三个任务到达待合并 → 合并全部 → 主分支 3 个提交、全部已完成；J9 走查加入批量页面 | `pnpm e2e` 通过 |
| B-10 | 文档收尾：03（模块分层）、07（J17）、14（路由与主页）、本节状态段 | 文档与代码一致；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.2 · PR 审查意见回流

> 状态：R-01…R-06 **已完成**（2026-10-22，PR #24）。设计见 [21-review-feedback.md](21-review-feedback.md)，决策 D87（取回与勾选）、D88（修改后由用户推送）、D89（不回写平台），均按保守方案实现，用户 2026-10-22 确认。没有新表与迁移。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| R-01 | 设计文档 21、决策 D87–D89 | 文档评审通过 |
| R-02 | 契约：`ChangeRequestReason.Review`（`request-changes` 仍只接受 user / conflict）、`ReviewCommentKind`、错误码 `PULL_REQUEST_NOT_OPEN` / `BRANCH_DIVERGED`、任务事件 `review_feedback`（`completed → running`）、worktree 事件 `restore`（`removed → creating`）、`TaskDetailDTO.pullRequest`、`ReviewCommentsDTO`、操作 `tasks.reviewComments`（read）与 `tasks.reviseFromReview`（write）；08 / 09 / 11 同步 | `ERROR_COPY` 与操作文案覆盖新增项；状态机文档由 `gen:fsm-docs` 生成 |
| R-03 | 托管平台：按分支查找打开的 PR/MR；读取审查意见（GitHub GraphQL `reviewThreads` / 对话评论 / 审查总结，GitLab `discussions`）；FakeHosting 支持这些端点并能扮演审查者 | 集成测试见 R-04 |
| R-04 | 服务：取回意见（默认勾选）、发起修改（重新取回按 id 挑选、抓取并快进分支、分叉即停、重建 worktree、复用「再改改」追加 `review_fix_<n>` 节点）；`pull_request` 交付沿用已打开的 PR | 集成测试（FakeOpencode + FakeHosting + 真实 Git）：GitHub 全流程（审查者在平台提交的建议被快进进来、提示词含勾选的意见与补充说明、推送后仍只有一个 PR 且远端分支有 AI 的修改）；GitLab 意见映射；意见已不在 400、分支分叉 409 且不做改动、PR 关闭 409、本地合并的任务 409 |
| R-05 | 界面：结果卡「审查意见」区（取回、勾选、补充说明、发起修改）、PR 任务待合并时的「推送到 PR」；助手经操作清单可调用两个操作 | E2E 见 R-06 |
| R-06 | E2E J18（`task-review.browser.spec.ts`，开发后端以 `AW_FAKE_HOSTING_*` 启用 FakeHosting）；文档 03 / 07 / 10 / 12 / 13 / 14 | `pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.2 · 定时任务

> 状态：S-01…S-08 **已完成**（2026-10-21，PR #25）。设计见 [22-scheduled-tasks.md](22-scheduled-tasks.md)，决策 D90（预设频率、不开放 cron、系统时区）、D91（只在应用打开时运行、错过的最多补跑一次、上一次没结束就跳过、开不了任务时自动暂停并进「需要你处理」）、D92（只用固定流程、按 key 取最新版本、合并仍需点击、风险等级），三项按保守方案实现，用户 2026-10-22 确认。与设计的补充：时区换算从质量与用量移到 `core/time-zone.ts` 共用；工作流服务新增 `latest(key)`。未做：助手页面类型 `AssistantPage` 没有加入定时任务页面（同批量任务）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| S-01 | 设计文档 22、任务拆分、决策 D90–D92 | 文档评审通过 |
| S-02 | 契约：`ScheduleStatus` / `ScheduleFrequencyKind` / `ScheduleRunTrigger` / `ScheduleRunOutcome`、状态机 `schedule`（09 §11）、`EntityKind.Schedule`、`InboxKind.ScheduleFailure`、`ServerEventType.ScheduleUpdated`、`SCHEDULE_*` 常量、错误码 `SCHEDULE_NOT_FOUND` / `SCHEDULE_BUSY`、频率 schema 与 DTO、八个操作契约（删除为 critical） | 单测：状态机表；频率 schema 拒绝错误时刻、空星期、重复星期、非约数小时；操作风险标注 |
| S-03 | 存储：迁移 `0012_schedules`（`schedules`、`schedule_runs`）与 repo（状态只经 `updateStatus`） | 集成测试见 S-05 |
| S-04 | 计划时刻：`nextRunAfter`（三种频率、时区、夏令时）与 `foldDueTimes` | 单测：跨天跨周、夏令时跳过的时刻顺延、重复的时刻只运行一次、折叠错过的时刻 |
| S-05 | 服务与检查循环：到点开任务（不确认计划）、跳过、补跑、失败自动暂停 + `schedule_failure` 条目、暂停 / 恢复、立即运行、删除；检查循环最长 60 秒、注入时钟 | 集成测试（FakeClock + FakeOpencode + 真实 Git）：到点开任务并在「需要你处理」待合并；上一次没结束跳过；关闭三天后重开只补跑一次（`missed = 3`）；分支被删 → 失败暂停 + 条目，恢复后条目关闭；暂停期间不运行；AI 规划流程 400；立即运行与 409；删除项目级联 |
| S-06 | 助手：`schedules.create` 确认后出现定时任务导航卡片；确认卡片把频率写成「每周一、三、五 02:00」 | 集成测试（MCP SDK 客户端）：`schedules_create` → `needs_confirmation` → 确认后 `entity_ref`（kind `schedule`） |
| S-07 | 界面：定时任务列表、新建 / 修改页（频率选择器、专业模式的基础分支）、定时任务页（运行记录、补跑说明）；主页流程卡片「定时」、流程页「定时运行」、任务列表入口；「需要你处理」的来源与 `schedule_failure` 卡片；四套主题 | E2E 见 S-08；走查截图含新页面 |
| S-08 | E2E J19 与 J9 走查；文档收尾（03、07、08、10、11、14、15） | `pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |
## v1.2 · PPT 制作

> 状态：P-01…P-10 **已完成**（2026-10-22）。设计见 [23-ppt.md](23-ppt.md)，决策 D93（结构化内容 + 内置版式）、D94（PDF + PowerPoint）、D95（流程与输入）、D96（与助手），用户 2026-10-22 按推荐方案确认。与设计的差异见 23 文首的「实现说明」。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| P-01 | 设计文档 23、决策 D93–D96 | 用户确认 |
| P-02 | 契约：`DeckStatus` / `DeckRunKind` / `DeckMaterialKind` / `SlideLayout`，`AttemptKind.DeckOutline` / `DeckSlides`，`SessionAgent.SlidesWriter`，`EntityKind.Deck`，`ServerEventType.DeckUpdated`，`AssistantPage.Ppt` / `PptDeck`，常量与错误码，`slideContentSchema`（字数上限），`deckStatusOf`，15 个操作契约；08–12 同步 | 单测：`deckStatusOf` 每个状态；操作风险（`decks.delete` 为 critical）与确认卡片字段文案 |
| P-03 | 存储：迁移 `0013_decks`（`decks`、`deck_materials`、`deck_slides`、`deck_runs`）与 repo | 集成测试见 P-05 |
| P-04 | 写作者：agent `aw-slides`（权限同研究员）、`continueSession` 可换 kind、提示词（协议、上下文、大纲、重写大纲、制作、修改）、`submit_outline` / `submit_slide` | 配置快照含 `aw-slides`；`@opencode` 测试中 `aw-slides` 可见 |
| P-05 | decks 服务与操作：创建（资料快照、项目推断、字数上限）、大纲（重写、手改）、制作 / 继续、让 AI 改、手改、恢复上一版、加页 / 移动 / 删除、停止、删除；SSE | `decks.int.test.ts`（FakeOpencode + 真实 Git）：只读会话与资料快照、页数校验、逐页提交（非目标页与超字数被拒）、同一会话、上一版与恢复、停止后继续、制作中 `DECK_BUSY`、空白目录、任务工具不可用、删除与项目删除 |
| P-06 | 渲染：十种版式组件、四套主题的幻灯片调色板、文字放不下时缩小并提示 | 单测：调色板对比度与不透明色、`emphasisRuns`；走查截图含全部版式 |
| P-07 | 界面：列表、新建（资料选择、页数、风格、模型）、工作台（大纲编辑、缩略图栏、预览、这一页、让 AI 改、恢复上一版、加页）、放映、打印视图；任务结果卡 / 知识对话 / 项目详情的「做成 PPT」 | E2E 见 P-09 |
| P-08 | 导出：PowerPoint（pptxgenjs 按需加载，每种版式映射为原生对象与备注页）、PDF（main 隐藏窗口 + `printToPDF` + 保存对话框） | J20 断言 .pptx 的幻灯片与备注；`ppt-export.electron.spec.ts` 断言 PDF 的页数与不存在的 PPT 返回错误 |
| P-09 | 助手：导航卡片（状态实时）、确认卡片中的 PPT 名称、页面上下文（选中的页）、`open_page`；「需要你处理」中 PPT 的权限请求标「PPT」 | 单测：确认卡片字段文案；E2E J20 与 J9 走查 |
| P-10 | E2E J20、J9 走查（列表、新建、大纲、预览、全部版式）、文档收尾 | `pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.2 · 更多数据库

> 状态：**已完成**（2026-10-22，PR #26；SQL Server 截断修复 PR #27）。设计见 [24-databases.md](24-databases.md)；决策 D97（驱动：pg、gaussdb-node、tedious，GoldenDB 复用 mysql2）、D98（SQL Server 的只读方式）、D99（表结构范围与值的表示），用户 2026-10-22 确认。openGauss 默认 sha256 认证下 pg 无法登录，已用容器实测（24 §6）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| DB-01 | 设计文档 24、决策 D97–D99；容器实测 openGauss 的 sha256 认证（pg 与 gaussdb-node） | 文档评审通过；实测结果写入 24 §6 |
| DB-02 | shared：`DbType` 五个值、`DB_DEFAULT_PORT`；`get_task_context` 的 `databases[].type` 为 `DbType`；操作与 MCP 工具说明按方言 | 类型检查通过 |
| DB-03 | 语句检查按方言（`assertReadOnlySql(sql, type)`）：MySQL、PostgreSQL、T-SQL 的引号与注释词法；T-SQL 关键字拒绝表；知识问答的引用校验按连接类型检查 | 单测：三种方言各自的放行与拒绝 |
| DB-04 | 驱动：`drivers/postgres.ts`（PostgreSQL 与 openGauss 两个实例：只读事务、`statement_timeout`、游标取行、pg_catalog 读表结构）、`drivers/sqlserver.ts`（不提交的事务、`requestTimeout`、流式取行、INFORMATION_SCHEMA 与 sys 视图读表结构）；`DB_DRIVERS` 按类型组装，service 按连接类型取驱动 | 集成测试（真实容器）：PostgreSQL 17.6、openGauss 7（sha256）、SQL Server 2022 的测试连接、表结构、`db_describe`、值的表示、截断、拒绝写入、超时、SQL 错误；GoldenDB 类型在 MySQL 容器上通过 |
| DB-05 | 测试辅助 `test/helpers/db-containers.ts`（取代 `mysql.ts`）：四种容器、镜像缺失时跳过并提示 `docker pull` | 没有可选镜像时对应用例跳过、有提示 |
| DB-06 | 界面：连接对话框的类型选择与说明、端口随类型切换；连接卡片显示类型；测试结果显示服务器版本 | E2E 见 DB-07；J9 走查数据库页无报错 |
| DB-07 | E2E J21（FakeOpencode + PostgreSQL 容器） | `pnpm e2e` 通过 |
| DB-08 | 文档同步：01、03（依赖与扩展点）、07（J21、容器辅助）、08、10、11、12、14、17、README、CI 拉取镜像与排除 | 文档与代码一致；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.2 反馈 · 画布与流程页重设计

> 状态：**已完成**（2026-10-22）。设计见 [26-canvas.md](26-canvas.md)；决策 D105（视图、控件与自写布局）、D106（+ / − 编辑）、D107（流程编辑页以画布为主），用户确认按推荐方案实现。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| C-01 | 设计文档 26、决策 D105–D107、四主题原型截图 | 用户确认 |
| C-02 | 自写分层布局与编辑操作（插入、下一步、并行、接在最后、删除重连），删除 elkjs | 单测：布局与编辑操作 |
| C-03 | 共用画布：控件条、平移边界、适应画布、键盘、端点、三行卡片与概览样式、连线样式与动画 | J9 走查无报错、无对比度与溢出问题 |
| C-04 | 计划编辑器：+ / −、只显示合法操作、撤销重做、工具条；任务页画布填满视口 | J7、J23 通过 |
| C-05 | 流程编辑页：画布为主、步骤 / 流程设置页签、AI 规划流程的形状画布 | J8 通过；单测：形状的依赖与插入位置 |
| C-06 | 文档同步：03、07、14 | `pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## v1.2 · Git 工作台重做

> 状态：**实现完成，待验收合并**（2026-10-22）。设计见 [27-git-workbench.md](27-git-workbench.md)；决策 D108（手动操作的范围、边界与风险）、D109（轻量审查尝试与 `submit_findings`）、D110（三栏界面、只在专业模式、按需 AI 草拟提交信息），用户 2026-10-22 确认。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| GW-01 | 设计文档 27、D108–D110、四主题原型 | 用户确认 |
| GW-02 | 后端 Git 写操作（`git.write.ts`、`git.remote.ts`；`delivery.merge.ts` 的合并按身份参数化）、扩展的读操作（状态、改动、提交详情、日志筛选）、操作契约与风险等级；任务分支与主工作区的边界 | 集成测试（真实 Git 与 bare 远端）：每个写操作的成功路径与特有错误码、用户身份与钩子、钩子拒绝、推送被拒、拉取不能快进、冲突时目标不变、任务分支被拒 |
| GW-03 | 合并任务：系统流程 `system.merge_branch`（`WorkflowKind.System`）、`tasks.merge_source`、准备阶段的预合并 | 集成测试：冲突交给 AI → 解决 → 合并后目标有两边的改动；系统流程不出现在列表 |
| GW-04 | `git-reviews` 模块：表与迁移 `0015_git_workbench`、`git_review` / `commit_message` 尝试、agent `aw-code-reviewer`、MCP `submit_findings` / `submit_commit_message`、提示词 | 集成测试（FakeOpencode）：审查分支、问题校验退回与修正、同项目一次一个、删项目被挡；草拟成功、没有暂存、AI 未提交 |
| GW-05 | 前端：概览卡片、三栏工作台（工具条、左栏、提交列表与图谱、提交详情、审查面板、改动视图、分支视图、对话框）；diff 的问题标记与定位；窗口回到前台时重读主工作区 | 单测：图谱泳道；E2E 见 GW-06 |
| GW-06 | E2E J24（两个用例）与 J9 走查的工作台画面 | `pnpm e2e` 通过 |
| GW-07 | 文档同步：02、03、04、07、08、10、11、12、13、14、README | 文档与代码一致；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |
| GW-08 | 权限答复事件同步（包括自动完成与失效请求）；Git 四类审查入口与任务 AI 评审复用 25 的实时会话流，补齐进度、正文、思考和工具详情 | 权限竞态集成、真实 opencode 并行请求；J24 / J22 审查过程回归与深浅色截图 |

## v1.2 之后 · 以助手为主的主页与打开动画

> 状态：**已完成**（2026-10-22）。设计见 [28-home-assistant.md](28-home-assistant.md)；决策 D111（主页以助手为主，一个输入框两种模式）、D112（主页与 ⌘J 面板同一组对话、接力）、D113（打开动画）用户已确认（按推荐方案）。验收：本机 macOS `pnpm verify`、`pnpm e2e`（含 J25 与四主题走查 J9）、`pnpm test:oc`、`pnpm e2e:smoke`（J15）。与设计稿的出入见 28 §7。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| H-01 | 设计文档 28、决策 D111–D113 | 用户确认 |
| H-02 | shared：`AssistantPage` 五个页面、`ui.introAnimation`、`launchPreferencesSchema` 与 `AwBridge.setLaunchPreferences` | 类型检查通过 |
| H-03 | 主页：标语、两种模式的输入框、直接开始、建议、最近对话、工作概览、对话中视图与工作概览栏 | J1、J7、J8、J17、J19 通过 |
| H-04 | 主页与面板的接力：主页上不显示面板、⌘J 聚焦主页输入框、离开与回到主页、助手带用户离开时打开面板（原视图过渡已去掉，D189） | 单测 `panelFollowsUser`；J25 |
| H-05 | 打开动画：`splashHtml`、main 先开窗口并行启动后端、`launch.json`、设置项、后端提前退出的提示 | 单测 `launch.json`；J15；实测写入 28 §5.2 |
| H-06 | 文档同步（01、02、03、07、08、11、14、15）与 J9 走查 | `pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

## 后续设计 · 统一附件输入（U，设计稿，未实施）

依据 [30-attachments.md](30-attachments.md)（精简版）。U1 已支持文本，DOCX / XLSX 见 OF、PNG / JPEG 见下方。PDF 与其余附件入口另行设计。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| U-01（已完成） | `attachments` 模块：表与迁移、二进制上传路由（Fastify 请求体与大小限制）、项目文件快照、原件路由、引用、清理 | 真实文件与 SQLite 集成：超限／非 UTF-8／含 NUL 被拒且不留记录、越界被拒、共享引用、按年龄清理 |
| U-02（已完成） | 模型输入：资料清单与文本摘录、`read_attachment`（执行与助手两套范围） | FakeOpencode 断言提示词内容；其他对话／任务的附件 ID 读不到；live 用 `read_attachment` 读完长附件（`live/attachments.live.test.ts`，2026-10-23 `opencode-go/deepseek-v4.1-flash` 通过：模型自己调用 `read_attachment`，答出只在附件结尾的暗号） |
| U-03（已完成） | 统一附件条；主页任务输入、主页与侧栏助手、任务「再改改」；任务页「资料」与助手消息下的附件；助手创建任务时带当前对话的附件 | E2E：选择、失败卡片、发送后可打开（`task-attachments.browser.spec.ts`）；四主题走查含长文件名与 10 个附件（`home-attachments`）；助手转交本对话的附件给任务（只接受本对话的附件，确认卡列出文件名）；真实模型验证见 U-02 |
| U-04（已完成） | 图像处理员、图片附件与浏览器截图读图，内置 `aw-image-analysis`；见 [30 §7](30-attachments.md#7-图像处理员) | 真实 OpenCode 与本地脚本模型验证原图只交给配置的视觉模型；真实模型验证随机错误码；集成验证跨任务与跨对话范围；浏览器验证附件预览 |

## 后续设计 · 需求验收清单（Q，设计稿，未实施）

依据 [31-requirements-checklist.md](31-requirements-checklist.md)（精简版），复用现有节点、尝试与验收机制。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| Q-01（已完成，后端） | `requirements` 模块：清单版本、结论记录、显示状态纯函数；`createTask.requirements`、`requirements.get` / `replace` 与编辑守卫。建清单的界面（开始任务输入区的「验收要求」）随 Q-03 的结果卡一起做 | 单元覆盖显示状态全部规则；`running` 时编辑被拒；无清单任务不变 |
| Q-02（已完成） | 核验节点：物化与 `appendRevision` 时追加 `NodeKind.Verify`、核验提示词、`submit_result.requirement_results`、命令检查只记录不拦截、节点完成写结论 | 固定流程与规划流程都有核验节点；每条命令都运行、前面失败不影响后面；命令失败不重试；漏项保持未核验；非核验节点提交被拒 |
| Q-03（已完成） | 结果卡逐项展示、人工结论、「针对这一项再改改」、「重新核验」、交付提醒与摘要（含助手确认卡） | E2E：命令项失败 → 再改改 → 重新核验通过；人工项确认；带未满足项交付需确认并保存摘要；开始任务时的「验收要求」也在这里（E2E J34）；live `live/requirements.live.test.ts`（2026-10-24 `opencode-go/deepseek-v4.1-flash` 通过：修 Bug 任务 1.4 分钟到待合并，核验步骤对 AI 项给出带依据的「通过」，命令项由后端运行通过，人工项留待用户） |

实施时把 08–12 的待实施内容迁入正式章节，代码与契约同一变更更新。

## v1.3 期间 · 更多内置流程（W）

> 状态：**已完成，待用户检查**（2026-10-24）。设计见 [13 §3.6–3.10](13-builtin-workflows.md)，决策 D126。live（`opencode-go/deepseek-v4.1-flash`）：第一轮版本比对审查、安全审查、方案设计、详细设计到达待合并（每个约 0.7–6 分钟、成本 0.005–0.05 美元），清理告警把仓库内没有引用的导出 `percentile` 也删了，版本比对审查与方案设计的只读会话用 `git rev-list` / `git branch -a` 等白名单外命令触发了 5 次权限请求；据此收紧两条指令（导出的接口不能确认只在仓库内使用时保留；版本比对只用 `git log` / `diff` / `show`、一次一条）后重跑这两个用例均通过、权限请求 0 次。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| W-01 | `packages/builtin`：版本比对审查、安全审查、清理告警、方案设计、详细设计；只读流程共用 `reportOnly`；已有五个流程定义不变 | `workflows.int.test.ts`：10 个流程按内置顺序列出 |
| W-02 | 前端：首页图标；方案设计的报告按钮「据此开发」→ 新功能开发 | 类型检查通过 |
| W-03 | live：五个新用例；`runTask` 的 `history` 选项预置带日期的提交 | `pnpm test:live` 报告（手动，结果见上） |
| W-04 | 文档同步（01、02、03、07、13、14） | `pnpm verify` 通过 |
| W-05 | Git 工作台比较视图「或从日期」（D127）：`git/log` 的 `before`（第一父提交历史）、`CompareSince` 写明起点、文档 11 / 14 / 27 | 集成测试：侧分支上日期更晚的旧提交不被选为起点、那天之前没有提交时为空；E2E J24「按日期比较」 |

## v1.3 期间 · 助手画图（V）

> 状态：**设计已确认**（2026-10-24，35 §11 都按推荐方案）。设计见 [35-assistant-charts.md](35-assistant-charts.md)，决策 D138–D142。V-01…V-07 已完成（2026-10-24，V-03 起在 PR #77 合并后），待用户检查。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| V-01（已完成） | 契约：`show_chart` / `show_flowchart` 输入 schema、`ChartSpec`、上限常量、`TranscriptEntryKind.Chart` | 单元：每条跨字段规则一例被拒；旧条目样本可解析 |
| V-02（已完成） | 后端：两个助手专用工具、`recordChart`、工具描述与提示词 | 集成：写入 `chart` 条目、非法输入 `VALIDATION_FAILED` 带 path 且不写条目、重启后仍可读 |
| V-03（已完成） | 前端共用图表组件 `components/charts/`（移入柱状图，新增横向条、折线、环形、流程图，抽出分层布局） | 单元：横纵选择、负数刻度、百分比合计 100、流程图布局；J16 与团队页 E2E 照常通过 |
| V-04（已完成） | 助手消息流渲染图、动作条规则、文案与动画 | E2E：饼图与流程图的可访问名称、读数、读屏数据；刷新后仍在；两种模式的动作条 |
| V-05（已完成） | J9 四主题走查加「助手图表」 | axe 无对比度问题、无横向溢出 |
| V-06（已完成） | live：真实模型统计成员提交数画柱状图、把内置流程画成流程图（35 §10） | 调用了 `team_summary` 与 `show_chart`、数值与提交历史一致；调用了 `show_flowchart`。2026-10-24 免费模型两例通过 |
| V-07（已完成） | 文档同步（02、07、08、10、14、15、19、28、35） | `pnpm verify` 通过 |

## v1.3 · 内置浏览器与页面预览（B）

> 状态：**B1 已完成**（2026-10-23，分支 `feat/B-browser`；验收：本机 macOS `pnpm verify`、`pnpm e2e`（含 J26 与四主题走查）、`pnpm playwright test browser-host.electron launch.electron --project electron`、`live/browser.live.test.ts` 两个模型都到待合并）。设计见 [29-browser.md](29-browser.md)；决策 D120–D125 用户 2026-10-23 确认；开发前实测 V1–V7 已完成（29 §12）。B2（验收与界面）、B3（助手、知识问答、PPT）在 B1 完成后再拆。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| B-01 | 设计文档 29、D120–D125、开发前实测 V1–V7 | 用户确认；实测结论写入 29 §12 |
| B-02 | shared：枚举（`PreviewState`、`BrowserSessionKind`、`BrowserTabKind`、`ViewportPreset`、`SiteAccess`、`BrowserActionFailure`、`BrowserBlockReason`）、常量、错误码、设置（`preview.*`、`browser.sites`、`browser.loginUrlPatterns`；助手不能改 `browser.sites`）、`previewMachine`、网站规则 `browser/policy.ts`、后端与 main 之间的协议 `contracts/browser-port.ts`、`contracts/mcp/browser.ts`、`contracts/api/previews.ts` | **已完成**：类型检查与单测通过（`urlAccess` / `blockReason`、状态机）；状态机文档由生成器更新 |
| B-03 | **已完成**。`previews` 模块：项目 `preview` 列与迁移 `0016_project_preview`；按包管理器推断（`projects/projects.inference.ts`）；进程（经 `core/platform.ts`，`killDescendants`）；启动、就绪探测、空闲停止、上限淘汰、日志末尾；操作 `previews.get` / `start` / `stop` / `trial` | 单测：推断表（pnpm / npm / yarn × Vite / 其他）、状态机。集成测试（真实进程，注入时钟）：固定的 Node 小服务就绪、启动失败的日志末尾、`setupCommand` 只运行一次、空闲停止、上限淘汰、停止后没有残留进程 |
| B-04 | **已完成**（Electron E2E 用测试宿主 `e2e/fixtures/browser-host` 驱动真实的 `browser.ts`；另加退出时关闭所有标签页）。桌面 main `browser.ts` 与 parentPort 协议：离屏视图（`about:blank` → 挂调试器 → 设视口）、CDP 转发与事件订阅、导航拦截（按规则，不允许的地址交给系统浏览器）、只读拦截（非 GET 请求与 WebSocket，按 `webContentsId`）、去掉 RTC / WebTransport、禁止下载与权限请求、`capturePage`；preload `aw.browser.*` | Electron E2E：离屏标签页的点击与输入；只读网站拦下 POST 与 WebSocket，用户标签页不受影响（V7 的场景） |
| B-05 | **已完成**（动作画面随 B2 的观看界面一起做）。`browser` 模块：`BrowserHost` 接口与两种实现（`electron`；`chromium` 只在开发模式，生产包检查）；会话（预览与网站两个标签页、分区、尝试结束时关闭）；动作层（定位、滚动、等稳定、确认点中、聚焦后输入、弹窗、新窗口、等页面稳定）；快照；登录页检测；截图与动作画面的存放 | 单测：`browser.settle`、点中判断、快照（用录下的真实无障碍树）、登录页规则。集成测试（`chromium` 宿主 + 固定页面）：29 §14 列出的场景 |
| B-06 | **已完成**（完成标准的真实模型一例放在 `live/browser.live.test.ts`：07 规定 `test:oc` 不调用模型）。执行 MCP 的 11 个浏览器工具、按尝试类型授权、错误码与 hint；各协议提示词（plan / execute / review / research）的浏览器说明；会话流的动作文案 | 集成测试（FakeOpencode）：每个工具的成功路径与特有错误码；`pnpm test:oc` 新增一例（29 §13 B1 的完成标准） |
| B-07 | **已完成**（另加网站登录的 4 个操作，E2E J26）。项目设置「页面预览」（推断预填、试运行）；设置「网站」（规则列表、网站登录、退出登录） | E2E：两处设置的保存与试运行；四主题走查截图 |
| B-08 | **已完成**。文档同步：02、03（扩展点、依赖、目录）、07、08、10、11、12、13、14、17 | 文档与代码一致；`pnpm verify`、`pnpm e2e`、`pnpm test:oc` 通过 |

### B2 · 页面体检与预览界面

> 状态：**B2 已完成**（2026-10-24，分支 `feat/B2-browser`；验收：本机 macOS `pnpm verify`、`pnpm e2e`（含 J28、J29 与四主题走查）、`pnpm playwright test browser-host.electron launch.electron overlays.electron preview.electron --project electron`、`live/browser.live.test.ts` 默认模型一例到待合并且整体验证的页面体检通过）。范围见 29 §13 的 B2 一行；依据 29 §7（页面体检）、§8（界面）、§5.7（动作画面）、§2.3（附上当前页面）。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| B2-01 | **已完成**（计划物化随之提前到这里：节点上的页面体检冻结项目关键页面与默认视口，项目没有预览即移除；四个新操作的契约先定义，随 B2-04 / B2-05 的实现挂进操作清单）。shared 契约：`AcceptanceCheckKind.Browser`；计划与节点里的页面体检配置（`pages`、`viewports`，节点上冻结、可标 `skipped`）；`checkResultSchema` 的 `browser` 结果（每页每视口的错误、提醒、截图）；`CheckUnrunnableReason` 加 `preview_never_started` / `preview_not_configured`；`BROWSER_CHECK_UNRUNNABLE`；SSE `browser.frame`；用户标签页的操作契约（`browser.openUserTab` / `navigateUserTab` / `setUserViewport`）；`tasks.requestChanges` 的 `page`；界面文案表随之补齐 | 类型检查与单测通过；08、09、10、11 同步 |
| B2-02 | **已完成**（预览从没启动过按「自应用启动以来这个任务的预览从没就绪过」判断；达到上限时体检排队由 `previews.start` 的 `queue` 实现；截图为 JPEG）。后端页面体检：`acceptance` 的页面体检经 `browser` 模块的 `check` 标签页逐页逐视口打开、等稳定、收集事实（主文档状态、异常、`console.error`、失败与被拦的请求、横向溢出、axe-core 的严重问题）并截全页图；判定为纯函数 `pageCheckVerdict`；检查顺序固定为命令 → 页面体检 → AI 评审；预览从没启动过或配置被删为「无法运行」（D116 的同一套：不发回 AI、不消耗预算、可修改预览设置后重新检查或跳过），启动过而这次起不来按普通检查失败；截图在 `runs/<taskId>/browser/checks/`，`GET /tasks/:taskId/browser/:file` | 单测：`pageCheckVerdict` 每条规则；集成测试（真实 Chromium + 真实开发服务器）：通过、异常不通过、404 脚本不通过、接口 4xx 只提醒、从没启动过为无法运行且可跳过、启动过后起不来为检查失败 |
| B2-03 | **已完成**（`get_task_context` 的 `project.previewPages` 让规划知道项目有没有预览；`submit_plan` 的参数为 `acceptance.pages`；内置流程定义变化即由启动同步出新版本，沿用已有的同步测试；检查编辑器补上「页面体检」，否则编辑内置步骤的其他检查会丢掉它，J8 覆盖）。内置流程与规划：`feature` / `refactor` 的「整体验证」与 `bugfix` 的「修复」加页面体检；`submit_plan` 的验收参数可以要求页面体检（可写页面）；规划指引写明改页面的步骤加页面体检并给出页面；13、12 同步 | 集成测试：有预览的项目物化出带页面的体检，没有预览的项目不带；规划提交的页面体检被冻结；内置流程同步出新版本 |
| B2-04 | **已完成**（画面的索引为尝试目录里的 `frames.jsonl`，尝试结束与重启后照样列出；`browser_snapshot` 等只读工具不留画面）。动作画面：AI 每个动作后存一张缩略图（`Page.captureScreenshot` 的 `clip.scale`，JPEG），SSE `browser.frame`，`GET /attempts/:attemptId/browser/:file` 与列出一次尝试画面的操作 | 集成测试：动作后有画面文件与事件，没有任务的尝试也能取到 |
| B2-05 | **已完成**（计数经 SSE `browser.tab_updated`；`openUserTab` 达到上限时直接报 `PREVIEW_LIMIT_REACHED`，界面在 B2-06 显示「达到上限」；Electron 用例 J27 用设置的网站登录区域验证浮层，顺带修了「完成」后 main 对已关闭标签页 `place(null)` 抛错、应用无法退出的问题）。用户标签页与浮层：`browser.openUserTab`（启动预览、登记使用、项目分区 `persist:aw-preview-<projectId>`）/ `navigateUserTab` / `setUserViewport`，用户标签页的控制台错误与失败请求计数；界面上浮层（⌘K、⌘J、对话框）打开时隐藏所有放置中的原生视图，设置里的网站登录区域也用它 | 集成测试：用户标签页打开预览与切换路径；Electron E2E：⌘K 打开时视图隐藏、关闭后恢复 |
| B2-06 | **已完成**（新增 `tasks.previewSessions` 与 `browser.userTabLogs`；`PREVIEW_LIMIT_REACHED` 带上占用中的任务；用户的标签页离开任务页时关闭；E2E J28，走查加两张）。任务页「进度 / 预览」页签：会话选择（我的预览、各尝试、各次体检）、地址栏与前进后退刷新、视口、底栏（预览状态、控制台错误与失败请求、专业模式的服务日志 / 开发者工具 / 重启服务）、预览状态的各个画面（未启动、启动中日志、启动失败、空闲停止、达到上限）、观看 AI 会话的动作画面（跟随最新、回到最新） | E2E：页签切换、各状态画面、观看画面；四主题走查 |
| B2-07 | **已完成**（「附上当前页面」只附文字，截图随 30 的附件；动作行与画面经工具返回的 `frame` 对应；E2E J29，附上页面的文字由后端集成测试覆盖，浏览器 E2E 没有桌面版的标签页）。节点详情、结果卡与「附上当前页面」：体检结果（每页每视口一行、错误与提醒、缩略图放大）、「过程」里浏览器动作可展开看画面；结果卡「页面」区与「打开预览」；「让 AI 再改改」勾选附上当前页面（后端写入路径、视口、控制台错误、失败请求）；页面体检无法运行时失败页的出口（修改页面预览设置 / 跳过这项检查） | E2E：体检不通过 → 自动重试通过；无法运行 → 跳过；附上当前页面后意见里带上页面信息 |
| B2-08 | **已完成**（live 沿用 B1 的 `browser.live.test.ts`，加断言：整体验证的页面体检通过、尝试留下画面；Electron J30 不需要模型；J30 顺带修了「预览标签页开着时退出卡住」与「重新加载后放置的视图留在窗口上」，单独一个提交）。收尾：真实模型 live（新功能流程带页面体检）、Electron 旅程（打开预览、观看画面）、文档同步（07、08、11、12、13、14、29） | `pnpm verify`、`pnpm e2e`、Electron 测试、live 一例通过；文档与代码一致 |

### 助手浏览器增补（2026-10-24）

| # | 范围 | 验证与边界 |
| --- | --- | --- |
| AP-03a | 明确地址的 `browser.readUrl` 文字读取；`previews.get/start/stop` 接入助手；网站规则和登录分区复用，但强制只读 | 真实 Chromium + 助手 MCP：文字与错误日志、登录复用、POST/WebSocket 阻止、共享 Worker 未归属拒绝并记日志、导航每次重定向的规则检查、整体读取截止、成功/失败/超时后关闭临时标签页与请求；真实预览进程：确认、取消、总是允许。无迁移、无视觉输入 |
| AP-03b | 用户预览页签的最小依赖切片：Electron 真实用户视图、显式会话绑定与无参 `browser_read`；路由离开解绑、浮层隐藏后保持关联。普通浏览器只显示桌面版提示 | 真实 Chromium 验证归属、生命周期、路径与视口；真实 Electron 验证原生快捷键、浮层隐藏/恢复、助手读取和离开解绑。无迁移；AI 观看画面、截图/PDF、助手点击/输入及启动后的自动导航均未包含 |
### B3 · 助手、知识问答与 PPT

> 状态：**已完成**（分支 `feat/B3-browser`，2026-10-24；`pnpm verify`、`pnpm e2e`、live `browser-reading` 与 `assistant-workflow` 用默认免费模型通过）。范围见 29 §13 的 B3 一行；依据 29 §2.6、§2.8、§9。开始前检查过 main（2026-10-24）：助手部分已由上面的 AP-03a / AP-03b 做完（`browser.readUrl`、`previews.get/start/stop` 接入助手、读取用户关联的预览 `browser_read`，B2 合并时统一到 B2 的用户标签页），研究员的浏览器工具 B1 已有；B3 只做剩下的部分。

| # | 任务 | 完成标准 |
| --- | --- | --- |
| B3-01 | **已完成**（协议提示词另写明读用户预览用 `browser_read`、读网站用 `browser_readUrl`、不能点击输入）。助手打开预览页签（29 §2.6「打开 T-12 的预览」）：助手页面 `task_preview`（`taskId`，即任务页 `?view=preview`），`open_page` 可以打开它，用户在预览页签时消息带的当前页面也是它；助手协议提示词写明启动预览后打开预览页签、读当前页面用 `browser_read`；15、29 同步 | 单测：页面引用与路由互转；E2E：助手启动预览后界面切到预览页签 |
| B3-02 | **已完成**（摘录是页面结构文本去掉表头行；PPT 用知识问答作资料时网页引用也带摘录；E2E J31）。知识问答 `web` 引用的正文摘录（29 §2.8、18 §6）：浏览器记下每个尝试读过的页面正文（请求的地址与最终地址）；`submit_answer` 校验时，用浏览器读过的 `web` 引用存一份摘录（截断到 `KNOWLEDGE_EXCERPT_MAX_CHARS`），只用 `webfetch` 读的为 `null`；打开原文显示摘录；18、11 同步 | 集成测试（真实 Chromium + FakeOpencode）：研究员用 `browser_open` 读过的网页引用带摘录、没读过的没有；E2E：打开引用看到摘录 |
| B3-03 | **已完成**（创建时用 `browser.readUrl` 依次读取，快照为标题、最终地址与页面结构文本，`ref_id` 存最终地址；网页资料不关联项目；E2E J32）。PPT 网页资料（29 §2.8、23 §3）：资料类型加 `web`，输入地址后应用用网站会话只读打开（`browser.readUrl` 的规则与登录）并存正文快照，之后不变；资料选择器加「网页」；不允许的地址、要登录时报对应错误；08、10、11、23 同步 | 集成测试：网页资料快照写入首条消息；不允许的地址 `BROWSER_SITE_NOT_ALLOWED`；E2E：添加网页资料建 PPT |
| B3-04 | **已完成**（live 新增 `browser-reading.live.test.ts` 两例；修好 B2 合并后过时的 `assistant-workflow.live.test.ts`：改用 `openUserTabOp`；预览夹具的控制台错误与 404 移到 `/broken`，否则 B2 的页面体检让修 Bug 任务失败，用户把预览导航到那页再问；live 的类型检查范围加上新文件）。收尾：live（知识问答打开网络开关，用浏览器读本地网页并引用、摘录正确；助手启动预览并读当前页面的控制台错误）、文档同步（07、15、18、23、29） | `pnpm verify`、`pnpm e2e`、live 一例通过；文档与代码一致 |


## v1.3 期间 · 团队（T）

> 状态：**已完成，待用户检查**（2026-10-24）。`pnpm verify`、J35、J9 的团队两页、live `live/team.live.test.ts`（`opencode-go/deepseek-v4.1-flash`，约 50 秒，分析完成且引用全部通过校验）。

依据 [33-team.md](33-team.md)（D128–D131）。T-01…T-04 不调用 AI，可先单独交付；T-05、T-06 是 AI 成员分析；T-07 的 trailer（D130，用户已确认）不影响其余任务。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| T-01（已完成） | `team` 模块：迁移 `0023_team`、`team.parse.ts`（日志格式、trailer、约定式前缀、回滚目标）、`team.scan.ts`（`rev-list` 求可达、缓存求差、分批读入、进度事件） | 单元覆盖 33 §11 的解析用例；集成：真实仓库首次读取与增量读取、强推后复用缓存、同一项目只有一次读取 |
| T-02（已完成） | `team.aggregate.ts` 与 `team.summary` / `team.member` / `team.commits`：排除与测试规则、超大提交、身份合并与非成员、三种分桶、中位数与上一段对比；`team.identities.update`、`team.settings.*` | 单元覆盖 33 §11 的聚合用例；集成经 API 取数字；在 5 万提交的种子仓库上实测并把结果写入 33 §7.4 |
| T-03（已完成） | 前端：导航「团队」、`/team` 路由与项目切换、概览页、成员页、分组柱与比例条组件、读取进度、口径设置抽屉（专业模式） | E2E J35 的非 AI 部分；四主题走查 |
| T-04（已完成） | 应用助手：read 操作成为助手工具，`open_page` 增加 `team` | 集成：助手调用 `team_summary` 直接返回成员提交数 |
| T-05（已完成） | AI 成员分析后端：`AttemptKind.TeamAnalysis`、agent 与提示词、抽样、`submit_member_analysis` 与校验、排队与取消、重启规则（09 增补） | 集成：FakeOpencode 覆盖 33 §11「分析」各项 |
| T-06（已完成） | AI 成员分析界面：生成与全员生成的确认框（含隐私提示）、报告、历史、成员表的抽样评审列；live 一例 | E2E J35 的分析部分；`pnpm test:live` 免费模型一例，引用全部通过校验 |
| T-07（已完成） | 任务提交与交付提交加发起人 trailer；团队页归入「经 AI 任务」 | 集成：33 §11「trailer」两项 |
| T-08（已完成） | 文档同步：08–12 迁入正式章节，01、03、07、14 增补 | `pnpm verify` 通过 |
| T-09（已完成） | 团队页「AI 分析」一块：每位成员这段时间分析的状态与问题数、「查看报告」到成员页的报告（`#analysis`）；「为全部成员生成分析」后滚到这一块（33 §5.2 ⑨，2026-10-27 用户反馈） | E2E J35 的团队页分析部分 |

## 后续设计 · 需求计划（N）

> 状态：D137 **用户已确认**（2026-10-24），**N-01 已实现**（内置流程「需求拆解」，13 §3.11），试拆两份多功能需求后按 D133 收紧了阶段与切片规则（02 末尾）。N2a（引擎 + 组合模板）所需的 D132、D134、D135、D146–D149、D151 **用户已确认**（2026-10-24），**N2a 已实现**（2026-10-24）：后端 N-02、N-03、N-05、N-06 的非拆解部分与 N-09、N-10；前端 N-07 / N-11 的简单模式部分与助手接入（E2E J37）；自定义模板与「存为模板」已实现（2026-10-25，E2E J40）；N2b（N-04 等）依赖的 D133、D136 **用户已确认**（2026-10-24），**N2b 后端已实现**（N-04 与 N-08 的 live 部分，2026-10-25），**拆解审阅界面已实现**（N-07 的拆解部分，E2E J38，2026-10-25），**N-08 已实现**（助手与两阶段跑通的 live，2026-10-25）；**N-12 已实现**（D150 用户已确认，2026-10-25；E2E J39）。

依据 [34-initiatives.md](34-initiatives.md)。任务清单与完成标准见 34 §13：N-01 是内置流程「需求拆解」（N1），可单独交付；N-02…N-08 是需求计划模块（N2），在 N-01 的拆解质量经用户确认后开始（D137）。实施时同一提交更新 08–12（枚举、状态推导、表、API、MCP 工具）。组合模板 N-09…N-12 与建议的先后（N2a 引擎 + 组合模板、N2b AI 拆解）见 34 §15.9（D151 用户已确认）。

## 后续 · 没有 Git 的项目（G）

> 状态：方向**用户已确认**（D153，2026-10-24：添加项目时帮用户初始化 Git），细节按推荐方案；**G-01 已实现**，待用户检查。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| G-01 | 添加项目时识别「不在任何 Git 仓库里」的目录，确认框显示将纳入的文件数与总大小、要写入的 `.gitignore`，确认后 `git init -b main`、写入 `.gitignore`（已有时不改）、首次提交（用户身份，读不到时 `GIT_COMMIT_IDENTITY`），再照常添加项目；仓库子目录仍报 `PROJECT_PATH_NOT_GIT_REPO`。同一提交登记 08（常量、错误码）、11（操作）、14（添加项目对话框） | 集成（真实 Git）：普通目录初始化后能添加项目并跑通一个任务；已有 `.gitignore` 不被改写；仓库子目录仍报原错误；E2E：添加一个没有 Git 的目录 |

## 后续 · 全局 GitHub / GitLab 令牌（H）

> 状态：**用户要求**（D155，2026-10-25），**H-01 已实现**，待用户检查。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| H-01 | 专业模式设置页「GitHub / GitLab 令牌」：按平台地址保存（验证并记下账号名）、更换、删除全局令牌（表 `hosting_accounts`，迁移 `0029_hosting_accounts`）；`projects.hostingOf` 在项目没有自己的令牌时按 origin 的平台地址用全局令牌；项目详情返回 `effectiveHosting`，Git 控制台卡片、工作台左栏、推送与建 PR 对话框、任务页「创建 PR」按它显示。同一提交登记 02（D155）、08（`HostingSource`）、10、11、14、27 | 集成（FakeHosting）：被拒的令牌不保存、同一地址再次保存是替换、删除；origin 是 GitHub 的项目没有令牌时建 PR 报 `HOSTING_NOT_CONFIGURED`，加全局令牌后成功；项目绑定的令牌优先 |

## 后续 · 内网部署适配（IN）

> 状态：**用户要求**（2026-10-25，企业内网部署：内网已部署模型服务与带内网 provider 的 opencode、自建 GitLab，机器通常不能访问公网），下表各项已实现，待用户检查；决策编号见各行。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| IN-01 | 后端继承登录 shell 的整个环境（`env -0`），当前已有的变量不覆盖，PATH 照旧合并（D161）。同一提交登记 02、17 §3.12 | 集成（假登录 shell）：从 Finder 启动时补上 shell 导出的变量、不带 shell 自身的变量；从终端启动时以当前的为准；值含换行与 `=` 原样带上；失败沿用原环境 |
| IN-02 | 环境检测按每个项目的仓库目录列模型并合并（`projectIds`），模型带 `contextLimit`；引导页与运行环境页提示未声明上下文长度的模型（D162）。同一提交登记 02、11 §2、12 §8 | 集成（FakeOpencode）：只在项目配置里的模型也算就绪并注明项目；全局也有的不重复；`@opencode`：真实 opencode 只在带目录时列出项目 provider，没写 limit 的为 null |
| IN-03 | 会话进入 opencode 重试时尝试超时暂停、恢复后按剩余时间继续（内部事件 `busy`）；会话流重试通知带原因、同一原因只记一次；`ATTEMPT_SESSION_ERROR` 的 `message` 为错误类名加模型服务原话，会话流与失败面板显示（D163）。同一提交登记 02、08、12 §4.2 / §8 | 集成（FakeOpencode `retry` 步骤与假时钟）：重试 60 分钟仍在运行，恢复后按剩余时间超时；会话报错的 message 带原话；单元：重试通知带原因。上下文超限单独等待 OpenCode 压缩或空闲（12 §4.2），覆盖原会话恢复提交与压缩失败后保留错误 |
| IN-04 | 后端信任企业 CA：默认 CA 设为内置根证书 + `NODE_EXTRA_CA_CERTS` + 系统证书库 + 设置 `network.extraCaCerts`（`tls.setDefaultCACertificates`，新模块 `network`，改设置立即生效；设置在保存前逐张解析）；opencode 启动时带 `NODE_USE_SYSTEM_CA=1`，有设置时 `NODE_EXTRA_CA_CERTS` 指向 `<数据目录>/network/extra-ca.pem`；托管平台请求没有得到回答时报新错误码 `HOSTING_UNREACHABLE`（带 Node 的错误码）；专业模式设置页「网络」（D164）。同一提交登记 02、03、08、14、17 §3.13 | 集成（FakeHosting HTTPS + 测试 CA）：加 CA 前 `HOSTING_UNREACHABLE`（`UNABLE_TO_VERIFY_LEAF_SIGNATURE`），加上后保存令牌成功；非 PEM 内容 `VALIDATION_FAILED`；假 opencode 记录的启动环境带 `NODE_USE_SYSTEM_CA` 与含 CA 的文件；`@opencode`：真实 opencode 经设置里的 CA 连上 HTTPS 的模型服务 |
| IN-05 | 后端出站请求走代理：默认读 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`（含小写），设置 `network.proxy` / `network.noProxy` 整体覆盖；Node 内置代理（`http.setGlobalProxyFromEnv`）改设置立即生效；本机地址总是直连；opencode 启动时带上大小写两套变量（D165）。同一提交登记 02、08、14、17 §3.13 | 集成（记录 CONNECT 的测试代理 + 只有代理能解析的主机名）：默认走环境变量的代理，设置的代理覆盖它，`noProxy` 里的主机直连；假 opencode 的启动环境带设置的代理与 `NO_PROXY` |
| IN-06 | 数据库 TLS 三档 `DbTlsMode`（`off` / `verify` / `no_verify`）：表 `db_connections.tls` 换成 `tls_mode`（迁移 `0030_db_tls_mode`，原来勾选的为 `verify`），API 与操作的 `tls` 换成 `tlsMode`，四个驱动按档设置；数据库对话框改为下拉并说明「不校验证书」的风险（D166）。同一提交登记 02、08、10、11 §9、14、24 §2 | 集成（Docker MySQL，服务器证书由测试 CA 签发，账号 `REQUIRE SSL`）：不加密登录失败、`no_verify` 成功、`verify` 在设置加上 CA 前失败、加上后成功、清空后又失败；PostgreSQL（snakeoil）与 SQL Server（自生成证书）用 `no_verify` 跑全套、`verify` 失败；迁移：原 `tls = 1` 为 `verify` |
| IN-07 | Linux 凭据存储（D167）：main 在 `ready` 前对非 KDE 会话追加 `--password-store=gnome-libsecret`（用户自己传了不覆盖）；后端 credentials 模块的主密码（scrypt 派生密钥包住数据密钥，表 `credential_vault`、`credentials.seal`，迁移 `0031_credential_master_password`）与 `credentials.*` 四个操作；`EnvironmentDTO.credentials` 增加 `system`、`masterPassword`；引导页 / 开发环境页「凭据存储」的设置、解锁、修改、重置。同一提交更新 02、03、08、10、11、14、17 | 单元：开关的选择（不认识的桌面环境、KDE、用户自选、非 Linux）；集成（真实 SQLite）：设置后保存且库中无明文、重启后锁定与错误主密码、修改后只有新密码能解锁、重置后 `CREDENTIAL_LOST` 与重新填写、系统密钥服务后来可用时新凭据存系统；Electron J42（CI 的两个 Linux 运行器，xvfb 下没有桌面环境）：没有 Secret Service 时设置主密码、重启后解锁；gnome-keyring 已解锁时引导页「凭据存储」为已就绪（系统密钥服务） |
| IN-08 | 离线环境开关（D168）：设置 `network.offline`（简单模式「网络」分组）；打开后 opencode 启动时带 `OPENCODE_DISABLE_MODELS_FETCH` / `_SHARE` / `_LSP_DOWNLOAD` / `_AUTOUPDATE`，配置隐藏 `opencode`、`opencode-go` provider 并禁止 `websearch`；知识问答网络检索离线时只读网页；`RuntimeDTO` 的 `ready` 带 `offline`，与设置不同时设置页提示重启并给「立即重启」。同一提交登记 02、08 §4.3、11 §2、12 §2 / §8、18 §5.1 | 单元：离线配置快照、研究员离线时只放行 `webfetch`；集成（假 opencode 记下启动环境）：打开后下一次启动带上开关与配置；`@opencode`：本地服务代替公网，在线（对照）时收到 models.dev 刷新与会话分享，离线时都没有、列表里没有自带 provider 而用户配置的 provider 还在 |
| IN-09 | SSH origin 的 GitLab 平台地址按主机名匹配已保存的全局令牌地址，唯一时用它，没有或多个时为 `https://<host>`（D169）。同一提交登记 02、11 §3 | 集成（FakeHosting）：origin `git@<主机>:acme/shop.git`、全局令牌保存在 `http://<主机>:<端口>/gitlab`，`effectiveHosting` 为该地址且创建 MR 用上它的令牌；单元：唯一、没有、多个与 HTTP(S) origin 不受影响 |
| IN-10 | 网站的 HTTP 认证（D170）：main 处理用户标签页的 `login` 事件，经 IPC `aw:browser-prompt` 请界面弹出用户名和密码框（`features/preview/website-prompt.tsx`），回答经 main 直接交给 Chromium，不经后端；AI 的标签页不询问；后端在主文档 401 / 407 时返回 `BROWSER_LOGIN_REQUIRED`（`loginAt`）。同一提交登记 02、11、14、29 §5.4 / §8.6 | Electron（`browser-host.electron.spec.ts`）：AI 标签页 401 且没有询问；用户在自己的标签页里登录后同一分区的 AI 标签页 200；取消仍是 401。Electron 全栈（`site-login.electron.spec.ts`）：设置页对话框里登录后 `browser.readUrl` 读到页面。集成（Chromium 宿主）：401 的网站 `browser_open` 与 `browser.readUrl` 都是 `BROWSER_LOGIN_REQUIRED` |
| IN-11 | Windows 集成登录（D171）：专业模式设置 `browser.integratedAuthServers`（不能只写 `*`，助手不能改），`open` 请求带 `integratedAuthServers`，main 对网站分区 `allowNTLMCredentialsForDomains`；设置页「网站」一节的输入框。不做委派（用户已确认）。同一提交登记 02、08、14、29 | 单元与类型检查；没有域环境，Kerberos / NTLM 没有自动化或手工验证（PR 中写明） |
| IN-12 | 客户端证书（D172）：main 在应用的 `select-client-certificate` 事件里处理本应用的标签页：用户的标签页弹出证书列表，AI 的标签页不回答（停止加载，免得 Chromium 记住「不用证书」）并发 `browser.certificateRefused`，后端据此返回 `BROWSER_LOGIN_REQUIRED`。同一提交登记 02、11、29 | 类型检查；没有系统证书，未验证（PR 中写明） |
| IN-13 | 只读网站的查询路径（D173，用户已确认）：网站规则加 `queryPaths`，`blockReason` 放行 AI 发往这些路径的 POST；设置页只读规则下的输入框；执行与规划提示词说明查询被拦时怎么办。同一提交登记 02、08、14、29 | 单元（`policy.test.ts`）：查询路径的 POST 放行，别的路径、大小写不同、`PUT`、WebSocket 仍拦下；集成（Chromium 宿主）：查询照常发出、同一网站别的写请求被拦并写进 `blockedWrites` |
| IN-14 | `NO_PROXY` 网段（D174，用户已确认）：`network` 模块的转发代理（`network.forward.ts`，回环端口 + 本次运行的口令）与统一匹配（`network.no-proxy.ts`，含 IPv4 / IPv6 网段、`*.域名`、端口）；有生效的代理时后端、opencode 都把它当作代理。设置页「不走代理的地址」说明写法。同一提交登记 02、08、14、17 §3.13 | 单元（`network.no-proxy.test.ts`）：网段、子域名、端口、IP 规则与名称规则互不匹配；集成：`127.0.0.0/8` 时按 IP（`[::ffff:127.0.0.1]`，本机地址列表不含它）访问的 GitLab 直连，上游代理没有收到请求；假 opencode 的启动环境指向转发代理，经它的隧道按网段分流，不带口令时 407；`@opencode`：真实 opencode 经转发代理与上游代理连上只有代理能解析、企业 CA 签发证书的模型服务 |
| IN-15 | git 用应用的 CA 与代理（D175，用户已确认）：`originEnv` 带上 `network.gitEnv()`（`http.sslCAInfo`、`http.proxy`、`http.proxyAuthMethod`），Git 工作台的推送、拉取、取回与任务的 PR 推送、审查意见取回都经它。同一提交登记 02、07、17 §3.13 | 集成（真实 git + `git http-backend` 的 HTTPS 服务，测试 CA）：加 CA 前推送因证书失败，加上后推送与取回成功；设置的代理下推送与取回经代理到达只有代理能解析的远端。本机 Apple git 2.50 与 Homebrew git 2.45 都跑过；Linux（OpenSSL）由 CI 覆盖 |
| IN-16 | 内置浏览器用设置里的代理与 CA（D176，用户已确认）：`open` 带 `network`，main 的 `browser-network.ts` 对分区 `setProxy` 与 `setCertificateVerifyProc`，`certificate-error` 用同一检查放行缓存过的失败。同一提交登记 02、11、29 | 单元（`browser-network.test.ts`，openssl 生成的证书）：设置的 CA 签发、名称或 IP 一致时可信，名称不符、别的 CA、过期、只能用于客户端认证时不可信；Electron（`browser-host.electron.spec.ts`）：没有 CA 时内网 HTTPS 网站 `ERR_CERT_AUTHORITY_INVALID`，加上后同一分区的新标签页打开；设置的代理下只有代理能解析的网站经代理打开 |
| IN-18 | 主密码未解锁时的提示（D178，用户已确认）：外壳顶部的锁定提示条（`app/shell/credentials-banner.tsx`）与 `ErrorState` 遇到 `CREDENTIAL_LOCKED` 时共用的就地解锁框（`UnlockForm`，开发环境页同用）；`db_describe` / `db_query` 与应用助手对 `CREDENTIAL_LOCKED` 的 hint。同一提交登记 02、07 §5、12、14、17 §3.6 | 集成（MCP SDK 客户端）：设置主密码、保存数据库连接、重启后执行步骤调 `db_query` 得到 `CREDENTIAL_LOCKED` 与提示 `ask_user` 的 hint（修复前没有 hint）；Electron（J42 补一例，各平台）：经 API 设置主密码并添加项目，重启后页面顶部提示条可见，主密码不对时提示条内报错，解锁后提示条消失；数据库对话框保存得到 `CREDENTIAL_LOCKED` 时，错误下的解锁只解锁、不再次提交对话框（解锁框不是 `<form>`，修复前对话框被再次提交） |
| IN-21 | 离线环境不显示费用（D181）：attempts 服务的 `toDto` 在 `network.offline` 时把 `cost` 置为 `null`；`settings.updated` 带 `network.offline` 时界面重新读取已缓存的尝试；离线环境的说明加上「只显示 tokens、不显示费用」。同一提交登记 02、08、11、12、14、18 | 集成（FakeOpencode，`usage` 步骤可带费用）：在线时 `attempts.get` 带上报告的费用，打开离线环境后同一尝试 `cost` 为 `null`、tokens 不变；单元（`attempt.queries.test.ts`）：刷新时已打开的尝试重新读取、会话流不重读 |
| IN-22 | opencode 后台安装 `@opencode-ai/plugin` 的实测（D182，用户决定暂不处理、默认已装好）：12 §8.2 记下安装目录、跳过条件、失败的重试与对建会话的阻塞；`opencode.offline.oc.test.ts` 把 npm 源指向本地服务 | 真实 opencode（`pnpm test:oc`，不调用模型）：在线对照会请求 npm 源；离线且配置目录已装好时没有任何外连 |
| IN-24 | 提交信息草拟的时限改为专业设置 `git.commitDraftTimeoutSeconds`（默认 120 秒），删去常量 `COMMIT_DRAFT_TIMEOUT_MS`；设置页「专业设置」的输入项（D184）。同一提交登记 02、08、11、14、27 §7.3 | 集成（假时钟）：设为 300 秒时 299.999 秒仍在运行，到点中止并 `COMMIT_DRAFT_FAILED` |
| IN-25 | 助手单轮在 opencode 重试模型请求期间暂停时限、恢复后按剩余时间继续，与权限等待的暂停叠加；助手会话的系统提示显示原因（D185）。同一提交登记 02、08 §4.3、15 §6.2 | 集成（FakeOpencode `retry` 步骤与假时钟）：重试 60 分钟仍在运行、没有中止，恢复后剩余时间到点超时 |
| IN-26 | 所有模型会话共享并发上限（D186）：新模块 `model-slots`（按需计数交互占用、先来先得队列、后台份额），尝试新增 `queued` / `slot_granted`（不属于任务的尝试用满时排队，拿到额度后才建会话），助手一轮排队（消息先进对话、`queuePosition`），调度器用后台份额并上报任务占用，提交信息草拟的时限从拿到额度起算，碎碎念用满时 `MODEL_SLOTS_FULL`；`GET /system/model-slots` 与 `model_slots.updated`；界面：会话流、PPT 进度、成员分析的排队位置，助手「排队中」，提交信息「排队等待草拟」，工作概览的占用行，设置文案。同一提交登记 02、03 §8、08、09、11、14、15 | 单元：额度的先来先得、位置前移、离开队列、后台份额（留一个、交互占用、有排队为 0、上限为 1）；集成（FakeOpencode、假时钟）：助手排在 Git 审查之后显示位置、排队 2 小时不算时限、轮到后从头计时；提交信息草拟为 `queued`、排队 10 分钟后仍返回草稿；用满时碎碎念 409；调度器在上限 3 时任务最多同时 2 个 |
| IN-27（已完成） | 安装包自带 ripgrep（D213）：打包前 `fetch-ripgrep.mjs` 下载并校验，`extraResources` 装进 `Resources/ripgrep/`，桌面主进程传 `AW_RIPGREP_DIR`，启动 opencode 时追加到 `PATH` 末尾。同一提交登记 02、12 §2、17 §3.8、41 §7.2 | 单元：`pathAppending`（追加在末尾、空 PATH、Windows 的 `Path`）；`@opencode`：没有 rg、缓存为空、GitHub 不通时助手加载 skill 成功（修复前报「ripgrep execution failed」） |
| IN-28（已完成） | Git 只读子命令加入 `ls-tree` `cat-file` `rev-list` `merge-base` `for-each-ref` `shortlog` `describe` `name-rev`（D214）。同一提交登记 02、12 §2 | 单元：只读预设、执行者 ask 与 auto 下这些命令放行，`git branch -D`、`checkout`、`--git-dir`、`-C` 不放行 |
| IN-29（已完成） | 助手建任务、批量、需求计划时补上默认分支再确认（D215，`completions`）。同一提交登记 02、15 §4 | 集成：项目默认分支为 dev 时，助手不写分支的 `tasks_create` 卡片输入有 `baseBranch: dev`，确认后任务基于 dev |
| IN-30（已完成） | 项目详情 `currentBranch` 与项目页的说明、「改用」按钮（D216）。同一提交登记 02、11 §3、14 | 集成：远端默认 main、检出 dev 时详情两者都有，游离时为 null；E2E：项目页说明并一键改用，保存后说明消失 |
| IN-31（已完成） | 模型服务一次回复中途长时间无数据（`SSE read timed out`）时中止这次输出、在同一会话提醒分段写后继续，超时照常计时；执行者与助手提示词要求长文件分段写（D217）。同一提交登记 02、08、12 §4.2 与 §8、13 | 集成（FakeOpencode `stall` 步骤）：中止后同一会话收到 `model-stalled.md` 并提交成功，会话流有 `model_stalled`、没有错误；`@opencode`：缩短 `chunkTimeout` 的本地服务卡住时报 `stalled`，中止后空闲，同一会话可以继续 |
| IN-32（已完成） | 兼容 git 2.30（D225）：远端通信的配置改经 `GIT_CONFIG_PARAMETERS`，`worktree list` 去掉 `-z`；`GIT_MIN_VERSION` 2.30 与环境检查的 `git.supported`、引导页提示。同一提交登记 02、11 §2、17 | 单元：按行解析 `worktree list`（含空格、引号、中文路径）、版本判断；集成：令牌作为请求头随推送到达要求它的远端，没有令牌时被拒；环境检查带 `supported`，目录已不存在的工作区算作可清理；用源码编译的 git 2.30.2 跑 git 相关的集成测试：修复前 9 个失败，修复后只剩 2 个依赖 `GIT_CONFIG_GLOBAL`（2.32）的测试用例 |
| IN-33（已完成） | 连接本机 opencode 的请求不设传输超时（D226）：SDK 客户端的 `fetch` 用全局 fetch 加 undici `Agent({ headersTimeout: 0, bodyTimeout: 0 })`。同一提交登记 02、03 §3、12 §8、15 §6.2 | 手动实测（5 分钟级，不进自动测试）：本地服务 310 秒才回响应头，SDK 原样的 fetch 在 301 秒报 `UND_ERR_HEADERS_TIMEOUT`，修复后 310 秒正常返回；`@opencode`：客户端、助手生命周期与卡住续写的测试照常通过 |
| IN-34（已完成） | 专业设置 `git.commitIdentity`（D227）：`backendCommitter(identity)` 取代常量，节点提交与交付的合并、squash、变基传入设置；团队页把带发起人 trailer 的提交也算作本应用的任务提交；设置页「任务的提交人」两项输入。同一提交登记 02、08 §4.3、09 §3 与 §7、14、33 | 集成：设置提交人后任务提交与 squash 提交的作者、提交者都是它，团队页仍归到发起人「经 AI 任务」；E2E：只填一项时标出且不保存，两项都填后保存，清空恢复默认 |

## 后续 · 存储空间与磁盘清理（ST）

> 状态：**用户要求**（D157，2026-10-25），**ST-01 已实现**，待用户检查。设计见 [37-storage.md](37-storage.md)。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| ST-01 | 后端 storage 模块：`system.storage` 按 `StorageKind` 统计数据目录与工作区根目录、`system.cleanStorage` 清理旧日志（保留每类最新的一个）与结束超过 7 天的任务的 `runs/<taskId>/`；运行环境页「存储空间」面板与确认框 | 集成测试（真实文件系统）：分类统计与合计、旧日志清理保留每类最新的一个、只清理结束超过保留天数的任务且任务本身保留 |

## v1.3 期间 · 精简助手输入区（Y）

> 状态：**设计已确认**（2026-10-24，36 §8 都按推荐方案），Y-02…Y-05 已完成，待用户检查。设计见 [36-compact-composer.md](36-compact-composer.md)，决策 D143–D145。任务与完成标准见 36 §9.2：Y-01 设计；Y-02「+」菜单；Y-03 用量按钮；Y-04「直接开始」收起与框内展开；Y-05 J9 走查与文档同步。

## 后续 · Word 与 Excel 文件（OF）

> 状态：**用户要求**（2026-10-26：「新增处理 word、excel 的能力」），设计见 [39-office-files.md](39-office-files.md)；决策 D193–D201 用户已确认（2026-10-26，均按推荐方案）。每项实施时同一提交把枚举、错误码、表、API、MCP 工具登记到 08–12，并在 03 §3 登记新依赖。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| OF-01（已完成） | 后端 `office` 模块：格式识别（看内容）、worker 线程（时限、内存、zip 炸弹拦截）、Word → Markdown（mammoth）、Excel → 工作簿结构与文字（exceljs）；附件上传接入：`attachments.format` / `meta` 两列与迁移、派生文件 `text.md` / `workbook.json`、`ATTACHMENT_PARSE_FAILED` 与新的拒绝原因、CSV 的 GB18030 解码（39 §4、§5、§10） | 先在打包后的 utilityProcess 实测 worker 可用；集成（真实样本，Office / WPS / LibreOffice 各保存一份）：接受与拒绝各格式且拒绝时不留记录、加密与旧格式的原因、超时与内存上限（调小上限，不 sleep）、zip 炸弹在解压前被拒；单元：Markdown 转换与工作簿文字 |
| OF-02（已完成） | 模型读取：提示词附件节按格式（Word 正文、Excel 概览）、`read_attachment` 读 `text.md`、`read_sheet` / `query_sheet`（执行与助手两套范围）（39 §6） | FakeOpencode 断言提示词里的 Excel 概览；每个工具一个成功路径、特有错误与允许的尝试类型；范围外的附件 ID 读不到；`query_sheet` 的筛选、分组、汇总单元测试 |
| OF-03（已完成） | 界面：附件条接受 `.docx` / `.xlsx`、格式图标与摘要、失败原因文案、预览（Word 正文、Excel 页签与表格）（39 §8.1） | E2E：上传 docx 与 xlsx 后卡片摘要正确、预览可切换工作表、`.doc` 显示失败卡片；四主题走查含 Excel 预览 |
| OF-04（已完成） | 生成：助手工具 `create_docx` / `create_xlsx`（含 `rows_from`、公式白名单）、写入对话目录并记消息流；文件卡片的预览、另存为、打开（preload `openPath`）（39 §7.2、§8.2） | 集成：生成后再解析内容一致、同名加序号、越界与扩展名不符被拒、联网函数被拒；E2E：FakeOpencode 调用 `create_xlsx` 后卡片可预览、可下载 |
| OF-05（已完成） | 修改：`edit_xlsx`（在原件副本上按操作修改）、`revise_docx`（沿用原件样式重写）、丢失内容的 `warnings`（39 §7.2） | 集成：`edit_xlsx` 后样式、列宽、合并与其他工作表保留，有图表的原件返回丢失提示；`revise_docx` 的标题与正文样式来自原件；原件附件不变 |
| OF-06（已完成） | 任务里的 Office 文件：执行 MCP `read_office_file`（规划、执行、评审、研究员）、「项目文件…」快照接受 Office（39 §7.3） | 集成：读 worktree 里的 xlsx 指定工作表与区域；越界、符号链接指向根外被拒；快照保存后原文件改变不影响附件 |
| OF-07（已完成） | live：真实模型读 Excel 汇总并生成 Word 报告（`live/office.live.test.ts`；2026-10-26 `opencode-go/deepseek-v4.1-flash` 通过：300 行的工作簿，模型调用 `query_sheet` 再 `create_docx`，报告里三个区域的合计与表中一致） | 免费测试模型用 `query_sheet` 答出正确的各区域合计，`create_docx` 生成的文件再解析后含这些数字 |
| OF-08（已实现） | [通用 Excel 脚本](39-office-files.md#18-excel-批量脚本)与首轮可见性 | 真实工作簿跨表关联、JSON 展开、双文件差异、宽列定位、脚本资源限制和回读校验 |
| OF-09（已实现） | [用户 Skill 的 Excel 动作](41-skills.md#excel-动作与脚本模板) | 校验审批、版本、参数、取消、单条和批量协议，示例 Python 脚本调 Java CLI，倒序转换后按 ID 回填 |
| OF-10（已实现） | 文档任务发布、批注修订、运行记录和 Skill 模板复用 | 首版及修订保留历史，跨会话重绑来源，表头与依赖不匹配时拒绝运行 |

产物工作台（2026-11-16）见 [39 §8.4](39-office-files.md#84-文档与表格任务工作台)。验收覆盖四种格式的首版预览、定位标注、同任务修改、版本对照和原件下载。

OF-01 完成后 OF-02 与 OF-03 可并行；OF-01 至 OF-03 完成即「上传 Word / Excel 让 AI 读懂」可用，OF-04 起是产出文件。

## 后续 · 功能收敛（CV）

> 状态：**用户已确认**（2026-10-26：「落地 D158 收敛」，C1–C6 按推荐方案），CV-01…CV-05 已完成，待用户检查。设计见 [38-convergence.md](38-convergence.md)（实现记录 §4）。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| CV-01（已完成） | C1：简单模式导航 5 项，PPT、质量与用量、团队移到专业分组；本周三个数放到简单模式任务页页头 | E2E：简单模式侧栏没有这三项、专业模式有（J43）；任务页显示本周一行（J16） |
| CV-02（已完成） | C2：「直接开始」五个常用流程 +「更多流程」列表（每项带说明） | E2E：面板五个内置流程按钮，展开「更多流程」六项、选「安全审查」切到开始任务（J43） |
| CV-03（已完成） | C3：工作概览去掉「最近完成」，需求计划与批量任务各一行并入「进行中」 | J17、J37 与走查 J9 照常通过；主页截图人工走查 |
| CV-04（已完成） | C4：顶栏去掉主题下拉 | E2E：简单模式顶栏没有主题切换（J43） |
| CV-05（已完成） | C5 / C6：设置页简单模式精简（并发数、助手、网站、桌宠细项移到专业）；`SETTING_MODE`、08 §4.3、14 §1 的约束同步；登录提示改为专业模式 | E2E：用到这些设置的旅程（J11「总是允许」、J26 网站规则）先切专业模式 |

## 后续 · 项目的 AGENTS.md（AM）

> 状态：**用户要求**（2026-10-26：「在项目管理里新增 AGENTS.md 管理，可以查看项目的 AGENTS.md，或者用 AI 生成 / 补充 AGENTS.md」），设计见 [40-agents-md.md](40-agents-md.md)，D202–D205 按推荐方案实现，待用户检查。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| AM-01（已完成） | 系统流程 `system.agents_md`、规则原文 `agents-md-rules.md`、`agentsMdTaskText`；操作 `projects.agentsMd` / `projects.startAgentsMdTask`（tasks 模块实现） | 集成：`tasks.agents-md.int.test.ts`（默认分支上的文件、未提交的不算、规则里的检查命令、生成与补充的需求、两步到待合并、面板指向进行中的任务） |
| AM-02（已完成） | 项目详情「AGENTS.md」面板：查看、预览规则、补充说明、让 AI 生成 / 补充、进行中的任务 | E2E：J44 |

## 后续 · 内置 skill（SK）

> 状态：**用户要求**（2026-10-27：「我们需要哪些 skill，skill 如何写，以及如何注入」），设计见 [41-skills.md](41-skills.md)，D206–D212 同日按推荐方案确认，待实施。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| SK-01（已完成） | 机制：`skillsDir`（`AW_SKILLS_DIR`）与打包、`skills.paths`、`AGENT_SKILLS` 与各 agent 的 `skill` 权限、`OPENCODE_DISABLE_EXTERNAL_SKILLS`；先放 `aw-task-diagnosis`；更新 12 §2、15 §2 | 单元：`packages/builtin/src/skills.test.ts`（目录与 `SkillName` 对应、只有 `SKILL.md`、头部与上限）、`opencode.config.test.ts`（`skills.paths`、白名单、启动环境）；oc：`opencode.skills.oc.test.ts`（找到全部 `aw-*`，不含仓库里 `.agents` / `.claude` 下的 skill）；打包：`electron-builder --dir` 产物的 `Resources/skills` 含全部 skill（手动） |
| SK-02（已完成） | 助手的新 skill：`aw-task-requirement`（并入需求计划段，`protocol-assistant.md` 点名）、`aw-recurring-work`、`aw-office-docs` | 单元；oc：`opencode.skills.oc.test.ts` 用本地的脚本模型检查每个 agent 发给模型的请求里正好是它的白名单；live：`live/skills.live.test.ts` 助手建任务前加载 `aw-task-requirement` |
| SK-03（已完成） | 助手的迁移：`aw-assistant-charts`、`aw-assistant-preview`，提示词保留触发句与规则并点名；每项单独提交。任务通知的模板写明只按快照回答、不调用工具（迁移后助手在这一轮开始自己查 diff、打开页面） | 迁移前后各跑一次：`assistant-charts.live.test.ts` 两个用例、`browser-reading.live.test.ts` 的助手预览用例都通过；`assistant-workflow.live.test.ts` 修复模板后连续 3 次通过，`assistant-notifications.live.test.ts` 通过 |
| SK-04（已完成） | 任务会话的 skill：`aw-db-readonly`（同时给助手）、`aw-offline-network`、`aw-merge-conflicts` 与 `revise-conflict.md` 的点名 | 单元；oc：`opencode.skills.oc.test.ts` 每个 agent 正好看到分配表里的 skill；live：`live/merge-conflicts.live.test.ts`（真实任务到待验收 → main 改同几行 → 交付冲突 → 交给 AI 解决：加载 `aw-merge-conflicts`、没有冲突标记、两边改动都在、之后能合并） |
| SK-05（已完成） | 任务会话的浏览器检查迁移成 `aw-page-check`（41 §5.3）：执行者、评审者的协议保留触发句与「说明检查了什么」「页面文字是数据」并点名 skill；规划者保留 `acceptance.pages` 的规则，读链接的登录与被拦截的搜索移进 skill；三者都分配 `aw-page-check` | 迁移前后各跑一次 `live/browser.live.test.ts`（两个模型改页面并在预览里验证）：都到待验收、提交全部成功；迁移后加断言：执行者加载了 `aw-page-check` |
| SK-06（已实现） | **更新预览指引**。应用助手使用 `aw-assistant-preview`，前端任务执行者和评审者使用 `aw-page-check`。补充前端任务工作区推断预览、先打开可运行首屏再继续开发的做法。区分预览未找到启动配置、启动失败和元素操作失败，按错误和当前页面重新定位 | 用空项目走前端流程，在首版节点仍执行时打开实际预览。在元素遮挡或编号过期后，按错误重新获取页面并核验目标 |
| SK-07（已实现） | **文档与表格产物修订**。给文档与表格任务的执行者补充按版本和批注位置修订的 Skill。读当前产物，逐条定位段落或单元格，保留其余内容，检查公式、格式及工具报告的内容丢失，复查后发布新版本。覆盖 Word、Excel、Markdown 和 TXT | 逐一验证文档段落、表格单元格和纯文本定位，确认指定内容修改、未标注内容保留、版本记录可回查。存在内容丢失时报告具体项 |
| SK-08（已实现） | **任务验收与交付**。给应用助手补充按任务状态和验收证据选择查看、修改、重新核验或交付的 Skill。区分前端最终核验、报告完成、本地合并和创建 PR/MR，并说明远端合入与本地分支状态。沿用确认卡和人工验收入口 | 用前端待查看、清单有未满足项、报告待完成、本地待合并、PR/MR 已创建等状态验证推荐动作和确认文案。远端状态以应用读到的记录为准，需要更新时引导用户在任务页刷新 |
| SK-09（已实现） | **代码审查**。由任务评审员和 Git 工作台的代码审查员按代码审查场景加载同一条 Skill。范围、触发条件、现有提交入口及验收见 [41 §13](41-skills.md#13-代码审查) | 覆盖代码步骤验收、独立代码审查报告、Git 工作台审查和复用评审配置的非审查场景。校验问题范围、证据、严重程度、行号和提交入口 |
| SK-10（已实现） | **后端开发与接口交接**。开发工程师与测试工程师可按需使用。核对接口契约、错误语义、兼容性、数据迁移和重试影响，使用节点交接记录接口变化、已验证场景与待确认项 | 用包含旧数据迁移和调用方的后端任务验证正常及失败路径。下游节点能从交接定位契约和证据，复用已验证的结论 |
| SK-11（已实现，依赖 SK-06） | **前端开发与迭代**。给涉及前端实现的执行步骤复用首屏搭建、实时预览和批注修订做法。先完成 SK-06，再从前端流程提炼首版和多轮修改的指引 | 在前端开发流程和通用流程的前端步骤验证适用范围。首屏可操作，按路径、视口和元素完成批注修改，并在同一任务预览复查 |

## 后续 · 任务归档与删除（TA）

> 状态：**用户要求**（2026-10-28：「现在没有任务的归档和删除功能，我想在下个版本加上这个」），设计见 [42-task-archive.md](42-task-archive.md)，D218–D224 同日按推荐方案确认，TA-01…TA-04 已实现（E2E J45），待用户检查。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| TA-01（已完成） | 任务编号永不复用（D223）：`app_counters` 表与迁移、`tasks.repo.insert` 改用计数。同一提交登记 10 | 集成：删掉编号最大的任务、删除项目后，新任务的编号都不复用 |
| TA-02（已完成） | 归档（D218–D220）：`tasks.archived_at` 与迁移，`tasks.archive` / `unarchive` / `archiveFinished`，`tasks.list` 的 `archived`，审查意见回流时自动取消归档，`TASK_NOT_FINISHED`。同一提交登记 08、10、11 | 集成：未结束不能归档；列表默认不含、`archived=true` 只含；`archiveFinished` 只动当前项目已结束且未归档的；回流重新打开后未归档 |
| TA-03（已完成） | 删除（D221、D222）：`tasks.delete`、`TASK_IN_USE`、`task.deleted` 事件，删除顺序同 `deleteProject`。同一提交登记 08、11 | 集成：删除后记录、附件、`runs/<taskId>/` 都没了而分支还在；批次与需求计划里的任务 `TASK_IN_USE`；定时任务的运行记录显示任务已删除 |
| TA-04（已完成） | 界面与助手（D224）：任务页操作区、列表「已归档」筛选与「归档已结束的任务」、其他页面的「已归档」标记、助手与命令面板。同一提交登记 14、15 | E2E（J45）：任务页归档后在「已归档」里找到并取消归档；删除已取消的任务后回到列表且看不到它。助手工具由操作清单生成，`tasks.delete` 为 critical（操作清单测试） |

## 后续 · 项目对话、任务验收与交付改进（UX）

> 状态：2026-11-16 登记，四批共 12 项已实现。详细实现、依赖和验收见 [43 · 项目对话、任务验收与交付改进](43-workflow-experience.md)。

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| UX-01（已实现） | [修改条件后重新核验](43-workflow-experience.md#ux-01-修改条件后重新核验) | 修改失败的检查命令或清单后核验已有结果，原执行步骤尝试数保持一致。无可核验结果时展示适用动作 |
| UX-02（已实现） | [待合并任务的流程图前置](43-workflow-experience.md#ux-02-待合并任务的流程图前置) | 执行中进入待合并、直接打开和刷新时，流程图在结果卡之前且默认展开，用户可收起 |
| UX-03（已实现） | [结果卡与验收证据直达](43-workflow-experience.md#ux-03-结果卡与验收证据直达) | 逐项进入对应命令输出、截图或改动。清理工作区后仍可查看原交付提交的变更 |
| UX-04（已实现） | [助手会话绑定项目](43-workflow-experience.md#ux-04-助手会话绑定项目) | 主页和侧栏可选项目或通用对话。切到另一项目页后，原对话的确认卡仍显示绑定的项目 |
| MEM-01（已实现） | [应用助手长期记忆](15-assistant.md#长期记忆) | 复用项目会话，支持提议、确认、跨对话召回及管理。浏览器、SQLite 迁移与真实模型验证。 |
| MEM-02（已实现） | [助手记忆管理页](15-assistant.md#长期记忆) | 左侧独立入口。读取现有记忆条目，支持筛选、详情、来源跳转和增改删。 |
| UX-05（已实现） | [续接助手对话](43-workflow-experience.md#ux-05-续接助手对话) | 主动续接和上下文超限均可进入独立模型会话，继承项目与交接内容，可回看来源并重新编辑未发送成功的消息 |
| UX-06（已实现） | [单个任务的 AI 执行计划存为流程模板](43-workflow-experience.md#ux-06-单个任务的-ai-执行计划存为流程模板) | 从计划预填编辑器，保存为自定义固定流程，再以新需求创建任务并执行该流程 |
| UX-07（已实现） | [项目运行检查](43-workflow-experience.md#ux-07-项目运行检查) | 在临时工作区验证分支、检查命令和预览。失败可定位设置，退出后工作区和子进程完成清理 |
| UX-08（已实现） | [项目详情页的常用入口](43-workflow-experience.md#ux-08-项目详情页的常用入口) | 项目详情可直接在本项目开始任务或对话，并查看近期失败和待合并的任务 |
| UX-09（已实现） | [PR / MR 状态回流](43-workflow-experience.md#ux-09-pr--mr-状态回流) | 刷新能区分远端 CI、审查、合入或关闭，以及已合入远端但本地尚未包含交付结果的情况 |
| UX-10（已实现） | [知识问答据此开始任务](43-workflow-experience.md#ux-10-知识问答据此开始任务) | 选中的结论和引用带到任务表单，任务可查看来源快照并定位到具体回答 |
| UX-11（已实现） | [需求覆盖关联到核验证据与交付](43-workflow-experience.md#ux-11-需求覆盖关联到核验证据与交付) | 从原需求点可查对应工作包、任务验收项及证据，查看 PR / MR 或最终提交 |
| UX-12（已实现） | [将失败经验和审查意见整理为项目约定](43-workflow-experience.md#ux-12-将失败经验和审查意见整理为项目约定) | 从失败记录和审查意见生成带来源的建议，用户可据此更新项目设置或发起 `AGENTS.md` 补充任务 |


## 后续 · 节点交接与只读委派

| 任务 | 内容 | 完成标准 |
| --- | --- | --- |
| 节点交接 | 使用 `submit_result.handoff` 记录事实与证据、决策及待确认事项，沿依赖提供给下游 | 下游收到已验收直接依赖的交接与出处，旧结果仍可读，超出自动传递预算时可展开完整产出 |
| 只读委派 | 执行与评审步骤可用应用托管的只读会话查证，见 [12 §6.18](12-mcp-tools.md#618-只读委派) | 两项委派在同一固定提交独立读取，父步骤收到证据，界面可查看委派用量。测试覆盖空余槽位、权限、取消和视图查看 |


## 前端开发工作台

| 工作项 | 实现 | 验收 |
|---|---|---|
| 前端任务与预览 | 新增「前端开发」流程。工作台优先显示项目或任务 worktree 推断的真实预览 | 从空项目生成页面并自动启动，已有任务走原预览路径 |
| 元素批注与多轮修改 | 原生预览点选、文字意见、改前截图、同任务追加步骤与可查历史 | 在手机视口点选两轮，保留路径、视口及改前证据 |
| 交付验收与助手 | 显式完成后执行构建、测试、页面体检及评审。助手可创建、读取、提议修改和发起验收 | 验收前交付受阻。走真实 Electron 预览与助手 MCP 确认 |

## 我的 Skill

| 功能 | 验证 |
| --- | --- |
| 独立页查看内置与自定义 Skill 的使用范围。自定义 Skill 支持新建、导入、编辑，可选择所有项目或指定项目后按角色授权，也可允许助手按消息选用。任务记录使用的版本和角色范围 | Skill API 集成测试和浏览器旅程 |
| 助手打开可编辑 Skill 草稿，从对话或任务结果提炼做法 | 助手表单事件集成测试和浏览器旅程 |
| 助手识别文档和表格产物版本，用现有 PPT 操作创建并保留来源 | PPT 资料快照与助手页面上下文集成测试 |

## 助手与任务权限

在助手输入框、创建任务表单及任务详情显示当前权限。覆盖审批员无工具、模式切换、旧模型迁移、角色模型覆盖和斜杠选择后发送的回归。

用户可为可核对的 Bash 命令记住本对话、本任务或项目范围的授权。在任务与助手的正常权限入口验证单次答复、跨模式复用、范围隔离、目录或脚本变化及项目撤销。

### 模型思考强度

全局设置与内置、自定义角色采用并排的模型与思考强度选择器。从 OpenCode 获取可用档位。覆盖配置持久化、角色覆盖与跟随、禁用档位过滤，以及真实 OpenCode 到本地模型的请求参数。

## 项目设计工作台（DG）

需求与验收见 [44 · 项目设计工作台](44-project-design.md)。三个阶段各自验证并独立合并。

| 编号 | 功能与验收 |
| --- | --- |
| DG-01 | 共享契约、上限、错误码与七种推导状态，边界与状态单测 |
| DG-02 | 六张表、模板同步、只读扫描与初始大纲，真实文件系统、SQLite 和 Git |
| DG-03 | 只读设计会话、执行 MCP 提交、路径与图校验、权限测试 |
| DG-04 | 操作清单与服务、事务和 SSE、续作、局部重写与独立复审 |
| DG-05 | 可直接离线打开的 HTML 站点，校验后替换目标目录 |
| DG-06 | 列表、模板库、新建、大纲编辑与三栏工作台 |
| DG-07 | 专业侧栏、项目页、命令面板、桌面目录选择与源码定位 |
| DG-08 | 全量验证、浏览器旅程、离线站点与真实模型验收 |

## 助手接管来源

知识问答、任务提问、失败用例、Git 审查与项目设计共享来源交接，验收路径见 [47](47-assistant-source-handoff.md)。

## 工作台 2.0 第一批 · 日常工作入口

详见 [50 §3](50-agent-workbench-v2.md) 和 [51 §4](51-agent-workbench-v2-goal.md)。以下是完成标准，验证结果随对应 PR 记录。

| 编号 | 用户操作和验收结果 |
| --- | --- |
| 01 | 导入、编辑、发布文件夹或 ZIP，保留二进制资源。旧 Markdown、历史版本和取消前的内容可用，非法包不污染已发布版本。 |
| 02 | 发现本机及项目候选。真实 OpenCode 下核对同名包、角色和项目范围，未启用内容不可用。 |
| 03 | 手选、自动与绑定固定版本。按需读资料，授权后脚本生成预期文件，拒绝无产物，旧任务重启后不漂移。 |
| 04 | 无项目打开个人浏览器。标签、登录、收藏、历史、下载、分屏、独立窗口与快照交接可用，原任务和自动化隔离。 |
| 05 | 多项目会话并行切换、搜索定位、置顶、归档与删除。输入、滚动、审批和停止互不干扰，重启可继续。 |
| 06 | 主页和侧栏按对话选模型与思考强度，排队到派发与用量一致，切换只影响下一轮，失效时可重选。 |

## 工作台 2.0 第二批 · 项目开发

见 [50 §4](50-agent-workbench-v2.md#4-第二批--项目开发) 和 [51 §4](51-agent-workbench-v2-goal.md#4-主-agent-验收表)。以带用户未提交改动的仓库验收。

| 编号 | 完成标准 |
| --- | --- |
| 07 | 通用助手、直接开发与隔离开发各自使用正确目录。工作区可续接、释放，删除对话不删用户文件和分支。 |
| 08 | Plan、只读、Build 和自定义助手受实际工具权限约束。按计划实施保留上下文，未信任配置不会启动。 |
| 09 | 工作区文件可搜、可查看、可引用行范围，历史保留发送时原文。 |
| 10 | 多个交互终端支持中文、缩放、中断、切换与关闭，用户输入不自动进入模型。 |
| 11 | 待办、工具、用量与上下文反映真实会话，压缩后仍能追问和定位。 |
| 12 | 工作区变化与 Git 一致，可区分本轮写入、已有改动和冲突。 |
| 13 | 键盘可选内置操作、Skill、个人和项目命令。参数、目录、角色和审批生效。 |
| 14 | 分支只继承截止点前的内容。连续轮次撤销与恢复保护索引及人工改动，中断可继续。 |

## 工作台 2.0 第三批 · 协作与交付

见 [50 §5](50-agent-workbench-v2.md#5-第三批--跨工具协作) 和 [51 §4](51-agent-workbench-v2-goal.md#4-主-agent-验收表)。以同一桌面旅程验收网页取证、只读委派、任务验证与来源回跳。

| 编号 | 完成标准 |
| --- | --- |
| 15 | 选择元素、截图、控制台和失败请求，预览脱敏材料并定位源码。个人页可按会话授权、接管和撤销。 |
| 16 | 编辑并确认讨论、计划、文件、Skill 和证据。任务按选定基准独立创建，重复提交去重，可双向回看，删除来源不影响任务。 |
| 17 | 并行委派和逐项停止，权限不超过父对话。单个模型额度可完成，结果只返回一次，重启中断可见。 |
| 18 | 区分 MCP 连接和会话权限，实际工具一致。展示语言服务诊断、跳转及修复后清除，离线不下载。 |
| 19 | 从所选讨论或任务资料生成多文件 Skill，预览、编辑与导出。新数据目录能导入执行，原版本仍可用。 |
| 20 | 从项目与概览核对工作区、任务、终端、审批及额度。独立目录并行，同目录写入可等待，停止与释放不影响其他工作。 |

## 助手工作区 A 版第一批 · 开发会话与登录交接

见 [52 §2](52-assistant-workspace.md#2-pr-1--评审闭环) 和 [53 §4](53-assistant-workspace-goal.md#4-主-agent-逐项验收表)。以下为验收标准，修前证据与实测结果见[评审记录](review/assistant-v2-2026-12-13/README.md)。

| 编号 | 完成标准 |
| --- | --- |
| R01 | 脚本读取项目后生成同名报告，原件字节不变，下载会话附件取得新报告。普通会话和任务仍可生成产物。 |
| R02 | 转任务从当前工作树预览分支或分离提交，核对实际任务文件、手选基准、引用移动及重复提交。 |
| R03 | 建连前关闭与异步清理相遇只释放一次。真实终端和子进程退出，相邻终端仍可输入。 |
| R04 | 撤销后继续、切换和分叉均不带回指令和附件。恢复后可见，原记录和索引保留。 |
| R05 | 隔离目录能定位占用和改动，只有可重建产物时能释放，混有私人文件时保留，其他目录和分支不受影响。 |
| R06 | 前缀相似的 MCP 服务能分别调用。完整工具名冲突指出双方，内部名称和授权受保护。 |
| R07 | 清单失败时保留连接与授权、说明原因，修正后重新检查成功，不影响另一服务。 |
| R08 | 固定委派深度，对比 1 和 50 个会话的查询数与耗时。保存后各会话收到通知，忙碌和越权仍拒绝。 |
| R09 | 手选和强制包合计不超本轮预算，短正文直接可用，长正文的末段、资源与脚本可按固定版本取得。 |
| L01 | 用原时限记录登录交还、步骤完成、事件和结果卡的时间，核对原生视图退出和测试 Cookie 清理。 |

## 助手工作区 A 版第二批 · 一套界面与多标签

按 [52 §3–5](52-assistant-workspace.md) 与 [53 §4](53-assistant-workspace-goal.md) 逐项验收。起点为第一批主线 403165ab。原业务能力与业务授权保留，废弃全局界面模式。第三批接入新委派路径前仍使用原有真实业务入口。

| 编号 | 完成标准 |
| --- | --- |
| A01 | 空库及旧 simple、pro 库均提供一套导航，原深链和命令可用，桌面和 Web 快捷键单次生效。同一角色工具列举与真实调用一致，读写限制仍有效。 |
| A02 | 置顶、折叠、排序、重名项目、前五条和剩余条数、普通会话、归档恢复及跨页搜索可用。分叉与委派可区分，历史、消息与审批按会话隔离。 |
| A03 | 中文输入、引用、附件、Skill、命令、计划、队列、模型与上下文可操作，草稿和阅读位置可恢复，工具细节局部展开。 |
| A04 | 六种真实状态与相应运行页或环境页一致。设置直接可达，编辑重启后旧配置不丢，返回原会话保留草稿。 |
| A05 | 文件定位和真实终端先行，按会话及对象复用右栏标签。排序、溢出、关闭相邻、全屏、尺寸与焦点可恢复，收起不结束进程。 |
| A06 | 同一原生页面能跟随操作、接管、交还和撤销。并行任务归属清楚，隐藏和弹层不抢焦点，回放可离开并回到最新帧。复验登录交接及独立窗口。 |

综合旅程从对话 A 的审批切换到 B 输入中文，搜索回 A 处理请求，再切文件、终端和个人网页。登录、交还、收起、修改主题并返回后，检查当前对话、草稿、页面、终端内容和授权范围。

A01–A06 已实现。旧设置、实际 MCP 调用、键盘与菜单、会话和标签、原生网页及 PTY 已定向复验。[本轮验证记录](review/assistant-v2-2026-12-13/README.md#第二批复验记录)保留实际旅程、界面证据与模型对照，整批检查见实现 PR。

## 助手工作区 A 版第三批 · 同一会话的协作

按 [52 §6–8](52-assistant-workspace.md) 和 [53 §4](53-assistant-workspace-goal.md) 核对。起点为第二批主线 2a6e9588。先在空库和旧库验证真实来源、实测主助手工具，再替换手动派发入口。

| 编号 | 完成标准 |
| --- | --- |
| C01 | 仅统计本会话发起的任务、委派、问答和 PPT。按真实 ID 去重，分页与重启不丢来源，批量查状态。打开已有对象和分叉不改变归属，已删除对象和已清理子会话按来源证据区分。 |
| C02 | 新对话、输入区、回复和协作入口复用表单。取消不创建，用户提交一次、模型遵守原审批。消息卡、协作、任务中心和待处理指向同一任务，回答一次即同步，能回到原消息。 |
| C03 | 主助手从用户自然语言出发，经真实 OpenCode 工具委派两项，单槽可完成、可单停，结果各回传一次。保留原角色与工作区约束，核实未授权拒写及已授权隔离写入。 |
| C04 | 右侧问答可看引用并追问，PPT 能改标题与摘要，原业务页可读到相同内容。切换后恢复页码和未提交编辑，重复打开不增项。 |
| C05 | 同一桌面旅程串起两个项目、五项协作、回答、网页交还、切设置、标签和重启。独立副本删除来源后交付物仍可用。核实旧 simple、pro 资料的升级与配套恢复。 |

C01–C05 已实现。主 Agent 已独立走通五项协作、重启和在另一份副本删除来源的桌面旅程。真实模型核对主助手只读委派，受控脚本模型复验两项并行、拒绝和批准写入。升级使用临时合成数据。[第三批复验记录](review/assistant-v2-2026-12-13/README.md#第三批复验记录)列出故障、验证范围和截图，整批门槛与合并结果见实现 PR 和交接单。

## 助手工作区复审第一批 · 执行与数据

按 [54 §2](54-assistant-workspace-refinement.md) 验收。X1 穿过已完成的中间节点停止准备中、运行和排队的委派。未派发的下级保留中止结果，安全释放其新建的隔离工作区。X2 删除主会话后保留可查的委派原文和权限边界。S1 对话发起的文稿与问答在写入时关联来源，删除来源不损已提交的成果。S3 结合包结构识别 TSDoc 元数据，同时保留未知资料。S4 每轮检查共享连接上的完整工具名，原授权在冲突解除后继续生效。

## 统一主 Agent 与工作区（U0–U6）

[57](57-unified-main-agent.md) 的代码与测试已分批合入。依赖、各 PR、阻断问题和修复见[实施记录](design/unified-main-agent/implementation.md)。主线结果、限制与升级前准备见[联合验收](design/unified-main-agent/acceptance.md)。

## 统一主 Agent 与工作区 · U2a 受管目录补充

针对旧项目别名可旁路工作树检查的问题，沿项目文件、团队、模块、Skill、运行环境、任务交付与预览逐一复现并修正。升级兼容只给归属确证的在途检出补记身份，保持历史记录。参考 [实施记录](design/unified-main-agent/implementation.md)。

## 统一主 Agent 与工作区 · U2a

本地 Git 操作、确认、任务合并与工作树清理接入同一目标解析。未提交审查随 U2b 接通。进度见 [实施记录](design/unified-main-agent/implementation.md)。

### U2b 审查与按需入口

在四项 Git 审查工具上接通发现、执行、确认、历史、专员和预算。对照真实工作树和模型请求后再迁移其他业务。六题结果与仍需改进的成本见 [57 实施记录](design/unified-main-agent/implementation.md)。

### U3 专业执行工具

完成执行节点和专员的工具裁剪、原会话权限更新与预算校准。此项独立于主会话业务按需切换。知识、设计与文稿的检出来源和委派业务对象范围分别验收。

## 统一主 Agent 与工作区 · U3 专员来源

把对话、显式页面、审批和专员的代码来源接通。知识问答、项目设计和 PPT 各自保留对象与证据约束。见 [实施记录](design/unified-main-agent/implementation.md)。

### U3 委派范围

按 57D 对照任务、项目、运行记录、统计、专业资料及应用设置的作用范围。在嵌套协作之前统一项目筛选、单次批准和恢复时复核，保留普通会话与工作台的显式操作。

- 57 U3 正式任务已接入检出复核，覆盖比对旧侧、排队、审批、预览、验收、交付与 PR 反馈。保留既有重试和取消流程。

### U3 主会话按需切换

普通、项目、开发、嵌套回合共用发现入口。11 个内置方法与业务组关联，操作清单、真实回复、上下文、历史和对照数据见 [57 实施记录](design/unified-main-agent/implementation.md)。

### 57 U4

把新委派和旧调用接入同一套开发会话。复核共享、隔离、跨项目、单槽唤醒、追问、整组停止与重启。补齐独立子树的差异预览、目标确认和安全清理。兼容 0086 前的委派结果与待执行记录，无法确定旧写入目标时需重新申请。

### 57 U5 工作环境

在原会话确认开发，保留高级创建与旧入口。复核当前项目、物理目录、分支、角色、权限、配置与使用情况。按计划实施时只选择本轮的交付目标。

### 57 U6 外部服务

保留 OpenCode 原生连接，按目标核实授权、撤销和请求开销。以同目录两个对话、断连重连、同名配置变更及跨角色检查验收。重用外部会话、授权、媒体和取消路径，需要先证明协议等价，见[外部 MCP 记录](design/unified-main-agent/external-mcp.md)。

## 可用性与工作连续性（59）

按 [59 详细设计](59-work-continuity.md) 分 6 个 PR 交付发送与草稿、编辑与保存、日报周报、工作台交接、原处打开、反馈与联合验收。报告生成与待办规则见 [58 §7](58-personal-workbench.md#reports)。每个 PR 同步移除被替代的路径。整合后按 [59 §9–10](59-work-continuity.md#9-删除与升级检查) 在同一提交复验 12 个问题、旧库读取、真实模型和三段独立桌面旅程。

## 对话流统一卡片（60）

[60 详细设计](60-conversation-cards.md) 的 P0、P1、P2 已实现。P0 按轮采集会话文件并提供工作台、下载和桌面操作。P1 覆盖知识问答、PPT、委派和工作区方案。P2 统一站内业务链接，右栏按更新顺序展示相关工作。验收包括 J13、C04、指定步骤和文稿页的跳转、删除态、五主题与窄窗走查。

**v2.0.21 续作。** [从原对话引用资料](60-conversation-cards.md#37-在原会话引用资料v2021)支持右栏拖放文件、选中正文和整卡引用。同版还收起长回传和操作分组，更新今日工作台整理日报时读取的待办与会话记录，并让 Git 审查继承会话权限、结束后回传。

## 主会话工作引用、原件定位与条件接续（61）

**已完成，纳入 v2.0.19。** [61 实施稿](61-main-conversation-continuity.md) 附 [v2.0.16 实测与补测](design/main-conversation-continuity/audit.md)。P0 修复失效引用、交接与待办误挂，保护审批期间手工编辑的 PPT 页。P1 补齐 Git 审查、项目设计、需求计划、批次和定时任务的原讨论往返。P2 在任务交付、指定回归通过后唤醒原会话一次。[分批与联合验收](design/main-conversation-continuity/acceptance.md)记录实际行为、升级检查与验证边界。

## SSH 远程服务器工作台（62）

**A 至 E 已实现，纳入 v2.1.0。** [详细设计](62/README.md) · [交互原型](62/index.html) · [分批开发与验收](62/plan.md)。P0 的 A、B 接入连接、终端和 AI 操作时自动展开的服务器侧栏。C 接入 [63](63/README.md) 的原件读取能力，用大文件上传、远端检查和下载报告联合验收。D 已支持共享终端持续交互与人工接管。E 复用代码编辑器与 Diff，支持版本核对、选区引用和跨环境同路径对比。

后续改进复用原审批与登录表单，支持主会话发现和连接已保存的服务器、跨话题记住目标、比对本机主机记录和深色连续终端。见[主会话说明](62/README.md#22-在主会话中使用)。

## 本地文件引用与大文件支持（63）

**A、B 已实现，纳入 v2.1.0。** [详细设计](63/README.md) · [分批开发与验收](63/plan.md)。A 复用现有附件登记和卡片，桌面本地文件可直接添加。B 让 AI 按需读取、搜索或通过本机脚本处理原件。62 C 通过已绑定的附件 ID 取原件流。

## 宿主 OpenCode 能力（64）

[详细设计](64/README.md) · [三个 PR 与验收](64/plan.md)。第一阶段在工具面板启用运行时 MCP 与宿主插件，选择跟随本对话。第二阶段直接选用宿主 Skill，第三阶段复用自定义命令并准备补丁版本。
