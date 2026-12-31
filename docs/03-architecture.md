# 03 · 架构与技术选型

## 1. 进程拓扑

```
┌──────────────────────────── Electron 应用 ────────────────────────────┐
│ main（薄）：窗口、菜单、文件夹选择、safeStorage 加解密、子进程生命周期、 │
│            浏览器标签页（WebContentsView，v1.3，29 §5.1）              │
│   │ preload：暴露 window.aw = { apiToken, appVersion, selectDirectory,│
│   │          openExternal, revealInFinder, exportPdf, …, browser }    │
│   │          （不含加解密；browser 只放置与导航用户自己的标签页）      │
│   ▼                                                                   │
│ renderer（React，由后端同源托管）── 相对路径 /api/v1 + SSE ──┐        │
│                                                         ▼              │
│ utilityProcess：后端服务（Node 24 + Fastify，127.0.0.1:随机端口）       │
│   ├─ /api/v1/*      REST（renderer 令牌）                               │
│   ├─ /api/v1/events SSE                                                │
│   ├─ /              构建后的前端静态文件（同源，D31）                   │
│   ├─ /mcp/exec      执行 MCP，Streamable HTTP（执行 MCP 令牌）          │
│   ├─ /mcp/assistant 助手 MCP（v1.1，独立令牌，server agent-workflow-app） │
│   ├─ SQLite（app.db）+ JSONL 日志                                       │
│   ├─ git CLI / GitHub / GitLab / 项目数据库驱动                          │
│   ├─ 子进程：任务 worktree 的开发服务器（页面预览，v1.3，29 §4）          │
│   └─ OpenCode：优先连接本机服务，也可托管随机端口的子进程             │
│         └─ 配置注入：mcp.agent-workflow → .../mcp/exec                 │
│                     mcp.agent-workflow-app → .../mcp/assistant（v1.1） │
│                     agent: aw-planner / aw-executor / aw-reviewer      │
│                            aw-researcher（v1.1 知识问答，18）           │
│                            aw-assistant（v1.1）                         │
│                     plugin: agent-workflow-bridge（注入 sessionID）     │
└───────────────────────────────────────────────────────────────────────┘
```

- **main 不含业务逻辑**。凡需要系统能力（选目录、加解密）的，renderer 通过 preload 调 main；后端需要加解密时经 utilityProcess 的 `MessagePort` 请求 main。
- **后端是唯一的状态权威**。renderer 不直接碰 Git、SQLite、opencode、项目数据库。
- **凭据加解密**：后端经 utilityProcess 的 `process.parentPort` 发 `credential.request`（`encrypt` / `decrypt`，协议 schema 在 `shared/contracts/credential-port.ts`），main 用 safeStorage 处理后回 `credential.response`；safeStorage 不可用时后端抛 `CREDENTIAL_UNAVAILABLE`。
- **浏览器标签页**（v1.3，29 §5）：后端经同一个 `process.parentPort` 发 `browser.request`（`open` / `setCertificates` / `setPolicy` / `close` / `cdp`，协议在 `shared/contracts/browser-port.ts`），main 回 `browser.response` 并主动发 `browser.cdpEvent` / `browser.blocked` / `browser.gone`。main 只做视图、CDP 转发与按共享的 `blockReason` 拦请求；动作层、快照与规则判断在后端 `browser` 模块。应用退出时 main 关闭所有标签页（不在窗口里的离屏视图会挡住 Electron 退出）。
- **后端可独立运行**：`pnpm --filter server dev` 用系统 Node 24 启动，renderer 用浏览器打开即可开发与跑 E2E（此时 safeStorage 由开发用的明文适配器替代，浏览器标签页由 playwright-core 启动的 Chromium 承载，仅限 `NODE_ENV=development`；这些分支在生产构建中被常量折叠删除，`pnpm build` 末尾的 `scripts/check-prod-bundle.mjs` 校验产物中不存在它们）。
- 每次启动随机生成 renderer 令牌与各 MCP 令牌，只在内存中使用。AW 后端和托管的 OpenCode 仅绑定回环随机端口。开发时后端固定 `DEV_API_PORT`，Vite 把 `/api/v1` 代理过去（D31）。外部 OpenCode 使用用户指定的回环端口，认证独立于 AW 令牌。
- **两套 MCP 权限隔离**：执行 MCP 只给执行任务的 AI 会话用，工具绑定到所属尝试；助手 MCP（v1.1，见 [15-assistant.md](15-assistant.md)）给应用助手用，能力来自操作清单，写操作需用户确认。

## 2. 关键运行流程

### 2.1 启动

1. main 先创建窗口（上次启动留下的主题底色，`<userData>/launch.json`）并显示打开动画页（28 §5，D113），同时启动 utilityProcess（后端），传入数据目录、令牌（令牌由 main 生成，窗口与后端共用）。
2. 后端：打开 SQLite → 执行迁移 → 启动 HTTP → 环境检测（git 版本、opencode 路径与版本）。
3. 按 D239 安装或更新本机插件，在配置的回环地址检查 `/global/health` 和版本。复用时在 AW 私有目录验证插件，随后按工作目录接通工具。托管时沿用 `opencode serve --hostname 127.0.0.1 --port 0` 和 `OPENCODE_CONFIG_CONTENT`。两者共用版本范围、SDK、全局事件流与调度器，复用时按 AW 会话和终端过滤事件。详见 [12 §2](12-mcp-tools.md#2-注入到-opencode-的配置)。
4. 恢复：把上次退出时仍为 `running/starting` 的尝试标为 `interrupted`（等待阻塞问题答案的除外，D46），对应节点回到 `ready`（不消耗预算）；仍在 `running`/`verifying` 而没有工作中尝试的节点回到 `ready`；仍在 `preparing` 的任务重新准备工作区。
4a. API 开始监听后（`app.start(port)`）调度器开始工作：重新派发 `ready` 节点、为规划中的任务启动规划会话。
5. 后端经 `process.parentPort` 通知 main 监听端口；动画播完（或被跳过、关闭、reduced-motion）后 main 在同一窗口加载 `http://127.0.0.1:<port>/`，令牌经 `additionalArguments` 传给 preload。后端在就绪前退出时，动画页显示「后台服务没能启动」与「退出」。

### 2.2 一个任务的生命周期

```
创建任务 → preparing：git worktree add -b aw/T-12-xxx <worktreesDir>/<project>/T-12 <base>
        → planning：新建 opencode 会话(directory=worktree, agent=aw-planner)，
                    提示词要求调用 MCP get_task_context → submit_plan
        → （无 confirm_plan 检查点）自动确认计划，生成节点
        → running：调度器派发 ready 节点 → 每个节点一次会话(agent=aw-executor)
                    → 模型改代码（原生 edit/bash）→ 调用 MCP submit_result
                    → 验收（测试命令 / AI 评审会话 submit_review）→ done
        → review：全部节点完成，生成结果卡（diff 统计、测试结果、各节点摘要）
        → 用户点「合并」→ merging → completed；清理 worktree 与分支
```

### 2.3 AI 提问

`ask_user` 工具：若任务未开启 `ask_on_uncertainty` 且模型给出了 `default_assumption`，立即返回「按假设继续」并把假设记入节点产出；否则创建「需要你处理」条目，工具返回「结束本轮，答案会作为下一条消息发给你」。会话空闲后节点进入 `waiting_input`；用户回答后后端向**同一会话**发送答案消息，节点回到 `running`。不依赖长时间阻塞的工具调用。

### 2.4 会话空闲但未提交结果

收到 `session.idle` 时，如果成果尚未提交且没有待回答的阻塞项，系统提醒一次。项目设计会话在提醒和压缩恢复时收到本轮目标、提交工具与校验反馈查询方式。提醒后仍空闲时，设计进入等待输入，用户可以在工作台继续原会话；其他尝试按 `ATTEMPT_NO_RESULT` 失败并使用既有重试预算。

### 2.5 权限请求

opencode 全局事件 `permission.asked`（含 `id`、`sessionID`、`permission`、`patterns`、`directory`）→ 创建「需要你处理」条目（类型 permission）→ 用户选择「允许一次 / 总是允许 / 拒绝」→ `permission.reply({ requestID, directory, reply: 'once' | 'always' | 'reject' })`（D34）。

## 3. 技术选型与依赖清单

版本为 2026-10-19 npm 最新稳定版，精确锁定（`.npmrc` 中 `save-exact=true`）。标「引入时锁定」的在首次使用的里程碑选定具体版本。

| 用途 | 依赖 | 版本 |
| --- | --- | --- |
| 桌面 | electron | 44.9.0 |
| 构建 | electron-vite / vite / @vitejs/plugin-react | 6.0.0 / 8.3.4 / 6.1.2 |
| 打包 | electron-builder | 26.15.3 |
| UI | react / react-dom | 19.3.1 |
| 路由 | @tanstack/react-router | 1.170.45 |
| 服务端状态 | @tanstack/react-query | 5.104.4 |
| 界面状态 | zustand | 5.0.15 |
| 画布 | @xyflow/react（布局为自写的分层算法 `canvas/layout.ts`，D105） | 12.12.0 |
| 无样式组件 | @radix-ui/react-dialog、@radix-ui/react-tabs（Dialog、Drawer、命令面板、Tabs）；Popover、Tooltip、DropdownMenu、Select 引入时锁定 | 1.3.1 / 1.2.1 |
| Markdown 渲染 | react-markdown + remark-gfm（不渲染原始 HTML，模型产出的摘要与报告） | 10.1.0 / 4.0.1 |
| 表单 | react-hook-form + @hookform/resolvers | 引入时锁定（M1 表单字段少，用受控组件） |
| diff / 代码高亮 | shiki（JavaScript 正则引擎、CSS 变量主题，按扩展名懒加载语法）；unified / split 视图与文件树为自写组件 `components/diff/`（D54） | 4.5.0 |
| 契约、根目录 Electron 端到端测试中的操作类型 | zod | 4.6.7 |
| 会话定时的五段 cron 解析与本地时区计算，计时仍使用统一 Clock | cron-parser | 5.10.7 |
| 导入用户 Skill 的 YAML 头 | yaml | 2.9.1 |
| HTTP | fastify（请求校验由操作清单挂载层直接用 zod 解析，见 D39） | 5.12.7 |
| MCP | @modelcontextprotocol/sdk | 1.32.1 |
| opencode 客户端 | @opencode-ai/sdk | **1.19.0（与 CLI 一致）** |
| 连接 opencode 的请求不设传输超时（D226） | undici（MIT；只用它的 `Agent` 作为 SDK 所用全局 fetch 的 `dispatcher`，`headersTimeout` / `bodyTimeout` 为 0；Node 内置的 undici 不对外导出 `Agent`，与 Electron 内置的同为 7.x） | 7.30.1 |
| opencode 插件类型 | @opencode-ai/plugin（仅类型，开发依赖） | 1.19.0 |
| SQLite | `node:sqlite`（内置，D30） | — |
| ORM / 迁移 | drizzle-orm（经 `core/db/node-sqlite-client.ts` 适配器复用 better-sqlite3 同步会话）+ drizzle-kit | 0.45.4 / 0.31.11 |
| MySQL / GoldenDB | mysql2 | 3.24.6 |
| PostgreSQL（v1.2，24 §1） | pg + pg-cursor（类型 @types/pg、@types/pg-cursor） | 8.23.1 / 2.22.1 |
| openGauss / GaussDB（D97） | gaussdb-node + gaussdb-cursor（华为云的 pg 分支，支持 sha256 认证；类型借用 pg 的，`drivers/gaussdb.d.ts`） | 0.2.2 / 0.2.2 |
| SQL Server（D97） | tedious | 20.3.8 |
| ClickHouse（24） | 用户提供的 ClickHouse JDBC `all` + 随应用发布的 SLF4J API / NOP，Java 桥接进程执行 HTTP(S) 只读查询 | 0.9.8 / 2.0.17 |
| Oracle（24） | 用户提供的 ojdbc8，Java 桥接进程执行只读查询 | 23.26.4.0.0 |
| 工作区释放时核对 npm 包内原文件 | tar（BlueOak-1.0.0，沿用锁内版本，只读取包条目，不解包到磁盘） | 7.5.22 |
| 子进程 | execa | 10.2.0 |
| GitHub / GitLab | @octokit/rest / @gitbeaker/rest | 22.0.1 / 43.8.0 |
| 日志 | pino | 10.4.0 |
| 本地和 SSH 终端显示、适配与搜索 | @xterm/xterm / @xterm/addon-fit / @xterm/addon-search（MIT） | 6.0.0 / 0.11.0 / 0.16.0 |
| 服务器认证与 SSH、SFTP 通道 | ssh2（MIT，服务端随 Electron 打包，使用 Node 内建算法，排除可选原生加速依赖） / @types/ssh2（仅开发） | 2.0.0 / 1.15.6 |
| 读取本机语言服务的 JSON-RPC 诊断 | vscode-jsonrpc | 8.2.1 |
| 读取带注释的 OpenCode 命令配置 | jsonc-parser | 3.3.1 |
| 测试 | vitest / @playwright/test | 5.0.5 / 1.64.1 |
| 界面走查的对比度检查 | @axe-core/playwright（E2E 中只跑 `color-contrast` 规则，M6-01） | 4.13.0 |
| 页面体检的可访问性规则（v1.3，29 §7.2） | axe-core（server 的运行时依赖，MPL-2.0，原样打包；`axe.source` 注入页面，只取 `critical` / `serious`） | 4.13.0 |
| 开发与测试用的浏览器宿主（v1.3，29 §5.2） | playwright-core（server 的 devDependency，只在 `NODE_ENV=development` 加载，不进安装包） | 1.64.1 |
| 类型 | @types/node / @types/react / @types/react-dom | 24.19.2 / 19.3.0 / 19.3.0 |
| 代码质量 | @biomejs/biome / dependency-cruiser / typescript | 2.5.15 / 18.6.0 / **6.0.3**（D29） |
| 静态文件 | @fastify/static | 10.1.6 |
| PPT 导出为 PowerPoint | pptxgenjs（MIT；依赖 jszip、image-size；渲染进程按需加载，不进首屏包，D94） | 4.0.1 |
| 读 Word 附件 | mammoth（BSD-2-Clause；正文转 HTML 后由 `modules/office` 转成 Markdown；默认不读外部链接的本机文件，D200） | 1.13.0 |
| 生成 Word 文件 | docx（MIT；传递依赖 jszip、xml、xml-js、nanoid、hash.js 为 MIT，sax 为 BlueOak-1.0.0；只在 `office-worker.js` 里，OF-04） | 9.9.0 |
| Excel 文件读入兼容 | saxes（ISC）按命名空间读 SpreadsheetML，jszip（MIT / GPL-3.0 双许可，按 MIT 使用）在内存中替换 ExcelJS 不识别的标签，保留原件。两者沿用 ExcelJS 已锁定的依赖版本 | saxes 5.0.1 / jszip 3.10.2 |
| 读写 Excel 附件 | exceljs（MIT；传递依赖有 jszip（MIT / GPL-3.0 双许可，按 MIT 使用）、unzipper、archiver 等，都是纯 JS；只在解析 worker 的包 `office-worker.js` 里，不进 `server.js`，D200） | 4.4.0 |
| Excel 局部计算 | quickjs-emscripten-core、@jitl/quickjs-singlefile-cjs-release-sync（MIT，内嵌 WASM，在可终止的 Office worker 中执行无宿主绑定的 JavaScript） | 各 0.32.0 |

**明确不引入**：Temporal / BullMQ（单机够用）、XState（见 D21）、tRPC（要可文档化 REST）、Tailwind（已有令牌与样式体系）、Monaco（v1 不在应用内编辑代码）、任何 ORM 之外的数据访问层封装。

新增依赖须在本表登记并说明用途。

Skill 包导入使用 `yauzl` 3.4.0（类型声明 `@types/yauzl` 3.4.0）。逐项校验 ZIP 原始条目和解压大小，避免同路径条目被覆盖后丢失冲突信息。

## 4. 仓库结构

```
agent-workflow/
├─ apps/
│  ├─ desktop/                 Electron main + preload
│  │  └─ src/{main,preload}/
│  └─ web/                     React renderer
│     └─ src/
│        ├─ app/               路由表、Provider、布局、导航配置
│        ├─ api/               HTTP 客户端、query keys、SSE 订阅
│        ├─ theme/             themes/*.ts、applyTheme、token 类型
│        ├─ styles/            base.css（由设计稿 ds.css 迁移）
│        ├─ components/        通用组件（Button、StatusBadge、Panel…）
│        ├─ canvas/            React Flow 节点类型、ELK 布局、画布工具栏
│        ├─ features/          按功能：home / tasks / task-detail / node-detail / inbox /
│        │                     projects / git / workflows / roles / databases / tools /
│        │                     runtime / settings / onboarding
│        └─ copy/              用户可见文案常量（状态名、按钮、提示）
├─ packages/
│  ├─ shared/                  纯 TS，无运行时依赖（除 zod）
│  │  └─ src/
│  │     ├─ enums/             所有枚举（as const）
│  │     ├─ constants/         默认值、限制值、命名规则
│  │     ├─ errors/            错误码表
│  │     ├─ fsm/               通用转换器 + 各实体转换表
│  │     ├─ contracts/api/     REST 请求/响应 zod schema
│  │     ├─ contracts/mcp/     MCP 工具输入/输出 zod schema
│  │     ├─ contracts/events/  SSE 事件 schema
│  │     ├─ operations/        操作清单契约（defineOperationContract）
│  │     ├─ workflow/          流程定义 schema、计划图 schema 与校验
│  │     └─ naming.ts          slug 转写（分支名、项目目录名）
│  ├─ server/                  后端
│  │  └─ src/
│  │     ├─ core/              config、db（含 unit-of-work 环境事务）、logger、event-bus、errors、http、operations、sse
│  │     └─ modules/
│  │        ├─ system/  settings/  credentials/
│  │        ├─ projects/  git/  hosting/  worktrees/
│  │        ├─ workflows/  roles/
│  │        ├─ tasks/  plans/  nodes/  attempts/  scheduler/  acceptance/  timeline/（task_events）
│  │        ├─ opencode/           runtime（托管与本机复用）、client、event-bridge、prompts
│  │        ├─ mcp/                server + tools/*
│  │        ├─ inbox/  delivery/
│  │        ├─ knowledge/          知识问答（v1.1，18）：对话、research 尝试、引用校验与原文
│  │        ├─ decks/              PPT（v1.2，23）：大纲、页面、资料快照、deck_outline / deck_slides 尝试
│  │        ├─ repository/         Git 工作台（27）：读仓库、用户自己的 Git 操作（repository.write.ts）
│  │        ├─ git-reviews/        Git 工作台的 AI 审查与草拟提交信息（v1.2，27 §4、§7.3）
│  │        ├─ previews/           页面预览（v1.3，29 §4）：任务 worktree 里的开发服务器，只在内存里
│  │        ├─ browser/            AI 的浏览器（v1.3，29 §5）：宿主、标签页、动作层、快照
│  │        ├─ team/               团队（v1.3，33）：提交缓存与读取、按成员统计、AI 成员分析的排队与 team_analysis 尝试
│  │        ├─ databases/          drivers/{mysql,postgres,sqlserver}
│  │        └─ network/            信任的 CA 与代理（D164、D165、D174–D176）：后端的默认 CA、转发代理与全局代理，opencode 启动时的变量，git 的配置，浏览器的设置
│  ├─ builtin/                 内置流程与角色（数据 + prompts/*.md）
│  └─ opencode-plugin/         agent-workflow-bridge（共同会话钩子）与 external（本机服务入口）
├─ e2e/                        Playwright：浏览器旅程、全主题走查（walkthrough）、Electron 旅程 J10、性能实测（*.perf.spec.ts）
├─ live/                       真实模型的 live 测试与示例仓库（fixtures/）
├─ scripts/                    构建插件、生产包检查、CSS 令牌检查、状态机文档生成
├─ docs/
└─ opencode-workflow-design-showcase/  设计参考（只读）
```

### 4.1 后端模块约定

每个模块目录：

```
modules/tasks/
├─ index.ts            对外唯一出口（导出 service 实例工厂与类型）
├─ tasks.operations.ts 操作实现：把清单中的操作契约绑定到 service（REST 由此自动挂载）
├─ tasks.routes.ts     仅非清单路由（流式、文件内容等），多数模块没有此文件
├─ tasks.service.ts    业务逻辑、状态转换、事务
├─ tasks.repo.ts       Drizzle 读写
├─ tasks.table.ts      Drizzle 表定义
├─ tasks.mapper.ts     行 ↔ 领域对象 ↔ DTO（需要时）
└─ tasks.service.test.ts
```

依赖方向（dependency-cruiser 强制）：

- `operations / routes → service → repo`；跨模块只能 import 对方的 `index.ts`。例外：表定义文件可以直接引用其他模块的表定义文件以声明外键（D43）。
- 知识问答（v1.1，18 §8）：`knowledge` 在 `attempts`、`projects`、`databases`、`inbox` 之上，`tasks`（删除项目）与 `mcp` 之下；研究尝试的 `task_id` 为空，由 `knowledge_turns` 指向。
- PR 审查意见回流（v1.2，21）：编排在 `tasks/tasks.review.ts`（取回意见、发起修改），用 `hosting`（`GitHostingProvider` 新增按分支查找打开的 PR 与读取审查意见）、`delivery`（抓取并快进任务分支）、`worktrees`（`restore` 重建）与「再改改」的节点追加（`tasks.changes.ts` 的 `appendRevision`）；不新增模块与表。
- 页面预览（v1.3，29 §4）：`previews` 在 `projects`（预览设置）、`worktrees`、`settings` 之上，将来的 `browser` 与 `acceptance` 之下。预览设置的推断在 `projects/projects.inference.ts`（添加项目时由 `projects` 调用，它不能依赖 `previews`）。worktree 删除前须先结束其中的开发服务器（17 §3），`worktrees` 提供 `onBeforeRemove` 钩子，由 `previews` 注册。
- 浏览器（v1.3，29 §5、§11）：`browser` 在 `previews`、`projects`、`settings` 之上，将来的 `acceptance`、`mcp`、`assistant` 之下；尝试结束与预览换端口经事件总线得知，不依赖 `attempts`。宿主由 `AppDeps.browserHost` 注入（`main.ts` 按环境选择）。
- PPT（v1.2，23 §12）：`decks` 在 `attempts`、`projects`、`tasks`（任务结果快照）、`knowledge`（对话快照）、`inbox` 之上，`mcp` 与 `assistant` 之下；PPT 尝试的 `task_id` 为空，由 `deck_runs` 指向。删除项目时 PPT 的 `project_id` 由外键置空，`tasks` 不需要知道 PPT。
- Git 工作台（v1.2，27）：`repository` 在 `projects`（项目与远端令牌）、`tasks`（任务分支的归属、合并任务）、`worktrees`、`delivery`（`mergeAsUser`：与交付共用一套合并实现，只换身份与钩子）之上；`git-reviews` 在 `attempts`、`projects`、`roles`、`settings` 之上，`tasks`（删除项目）与 `mcp` 之下，审查尝试的 `task_id` 为空，由 `git_reviews` 指向。
- 批量任务（v1.1，20 §9）：`batches` 在 `tasks`、`workflows`、`settings` 之上，`assistant` 之下；`tasks` 不知道批次（批次表引用任务表）。两者共用 `tasks.deliverOutcome`（交付一个任务并返回结果，冲突与检查失败不抛错）。
- 需求计划（v1.3，34）：`initiatives` 在 `tasks`、`workflows`、`attachments`、`settings` 之上，`assistant` 之下；`tasks` 不知道需求计划（工作包表引用任务表）。经事件总线的 `task.updated` 得知工作包任务的变化；删除项目时经 `tasks.onProjectDeleted` 释放资料附件的引用。
- 定时任务（v1.2，22 §11）：`schedules` 在 `tasks`、`workflows`、`inbox` 之上，`assistant` 之下；`tasks` 不知道定时任务（运行表引用任务表）。检查循环（`schedules.timer.ts`）用注入时钟，`app.start` 时与调度器一起启动，收到 `schedule.updated` 时重排；时区换算在 `core/time-zone.ts`，质量与用量共用。
- 任务域的服务分层（D45）：`inbox`、`plans`、`timeline`、`worktrees` → `attempts` → `acceptance` → `nodes` → `tasks` → `scheduler`；`mcp` 在最上层。`assistant`（v1.1）与 `mcp` 同在最上层：它从 `app.ts` 拿到其余所有模块的操作实现来生成工具，并用 `attempts` 的会话流存储与会话视图、`tasks` / `projects` / `workflows` 查页面上的名称。尝试经 `attempts.onSignal` 通知其所有者（节点、规划、评审），不反向依赖；需要完整任务上下文的入口（`inbox.resolve`、`projects.delete`、节点通过/驳回/重试、删除流程与角色）由 `tasks` 实现。`databases` 在 `projects` 之下（项目详情列出关联的连接），任务上下文与数据库 MCP 工具经 `tasks` 使用它；`workflows` 依赖 `roles`（校验流程定义）。
- 我的 Skill（41 §12）由 `skills` 读取项目和流程，任务服务创建任务时保存 Skill 快照。尝试和助手共用固定版本的正文与资源读取入口，按整轮可用上下文提供正文或分页指引。开发会话的脚本输入取自工作区，输出交给对话附件目录。
- 跨服务的写入用 `core/db/unit-of-work` 的 `transact`（嵌套加入外层事务，事件在提交后发出，D44）。
- `core` 不依赖 `modules`；`shared` 不依赖任何 app/package；`web` 只依赖 `shared`。
- 模块间不循环。需要反向通知时用 `core/event-bus` 发领域事件。

### 4.2 扩展点（只在这些地方定义接口）

| 扩展点 | 接口 | v1 实现 |
| --- | --- | --- |
| 托管平台 | `GitHostingProvider` | github、gitlab |
| 数据库 | `DbDriver` | mysql（含 goldendb）、postgres（PostgreSQL 与 openGauss 两个实例）、sqlserver（v1.2，24） |
| 验收方式 | `acceptance` 模块的检查函数（`runCommand` / `review`，结果为 `CheckResult`） | command、ai_review |
| 主题 | `ThemeDefinition`（数据） | 4 套 |
| 流程与角色 | `WorkflowDefinition` / `RoleDefinition`（数据） | 11 个流程、4 个角色 |
| 浏览器宿主（v1.3，29 §5.2） | `BrowserHost`（`request(op)` / `onEvent`） | 经 parentPort 由 Electron main 执行（桌面版）；playwright-core 的 Chromium（仅开发与测试） |
| 执行 MCP 工具 | `McpToolDefinition`（schema + handler + 允许的尝试类型） | 见 12-mcp-tools |
| 功能操作 | `OperationContract` + `implement()`（见 §5） | 各模块 |

其他地方不为「将来可能」预留抽象。

## 5. 操作清单（Operation Registry）

应用的每个对外功能操作在 `shared/operations/`（输入输出 schema、元数据）与 `server/modules/<m>/<m>.operations.ts`（handler）中**只定义一次**，以下入口全部从清单派生：

| 入口 | v1.0 | v1.1 |
| --- | --- | --- |
| REST API | ✅ 路由由清单挂载 | |
| ⌘K 命令面板 | ✅ `expose.palette` 的操作 | |
| 助手 MCP | 预留字段 | ✅ `expose.assistant` 的操作（剔除凭据与 `assistantOmit` 字段，按界面模式过滤，D65） |
| 对外 MCP（供 Claude Desktop 等外部客户端） | — | 候选 |

```ts
// shared/operations/tasks.ts
export const startTaskOp = defineOperationContract({
  id: 'tasks.start',                     // 领域.动作；助手工具名 tasks_start
  title: 'op.tasks.start',               // 文案 key
  description: 'Create a development task and start it',   // 给模型看的英文说明
  input: createTaskRequestSchema,
  output: taskDetailSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/tasks' },
  expose: { palette: false, assistant: true },
  credentialFields: [],                  // 此类字段不会出现在助手工具 schema 中
  // assistantOmit: [...],               // 可选：其他助手不能设置的字段（D65，如 settings.update 的 assistant.alwaysAllow）
  // produces: { kind: EntityKind.Task, ref: (t) => ({ id: t.id, title: t.title }) },  // 可选：产出的对象（D66，助手的导航卡片）
  // refs: { projectId: InputRef.Project, workflowId: InputRef.Workflow },  // 可选：指向对象的输入字段（D84，确认卡片显示名称而非 id）
});

// server/modules/tasks/tasks.operations.ts —— 闭包持有本模块 service，由模块 index.ts 的工厂组装
export function taskOperations(tasks: TasksService) {
  return [
    implement(startTaskOp, (input) => tasks.create(input)),
    // ...
  ];
}
```

- `core/operations` 负责：把清单挂载为 Fastify 路由（统一校验、错误映射）、提供 `GET /operations` 给命令面板、v1.1 生成助手 MCP 工具。
  - 输入：路径参数、query、body 合并为一个对象后用 `input` 解析（路径参数优先，body 必须是 JSON 对象），失败 400 `VALIDATION_FAILED`。
  - 输出：handler 返回值用 `output` 解析后返回，DTO 之外的字段被剥离；不匹配视为缺陷（500）。`http.status` 缺省 200，`output` 为 `z.void()` 时 204。
  - `GET /operations?expose=palette|assistant`：`palette` 只含 `expose.palette` 且非 `critical` 的操作；每项含 `id`、`title`、`description`、`risk`、`mode`、`method`、`path`、`inputSchema`（JSON Schema）。
- SSE、会话流 transcript、diff 文件内容等流式或二进制接口不走清单，单独定义路由（清单只管「一次调用、一个结果」的操作）。
- 执行 MCP 工具（12）**不**来自清单：它们绑定在尝试上，语义不同，单独用 `defineMcpTool` 定义；两者共享 service。
- 新增功能 = 写 service + 注册操作；不手写 route。

## 6. 配置化

- **常量与枚举**：全部在 `packages/shared/src/{enums,constants}`，见 [08-enums-and-errors.md](08-enums-and-errors.md)。
- **用户设置**：存 SQLite `settings` 表，键名与默认值在 `shared/constants/settings.ts` 一处定义，带 zod schema。
- **应用配置**（数据目录、opencode 路径覆盖、日志级别）：`core/config.ts` 从环境变量读取一次并校验，其他代码只读 `config` 对象。
- **导航菜单**：`web/src/app/navigation.ts` 配置项含 `visibleIn: 'simple' | 'pro'`。
- **文案**：`web/src/copy/*`，组件中不写裸中文字符串（除临时调试）。
- **主题**：`packages/shared/src/theme/themes/*.ts`，见 [14-ui-spec.md](14-ui-spec.md#4-主题配置)。
- **流程与角色**：`packages/builtin` 下的数据文件 + Markdown 提示词，首启时写入数据库（`kind=builtin`，只读；用户可复制后修改）。

## 7. 数据目录

位置为 Electron 的 `userData`：macOS `~/Library/Application Support/Agent Workflow/`，Windows `%APPDATA%\Agent Workflow\`，Linux `~/.config/Agent Workflow/`（17 §3.1）。

```
<userData>/
├─ app.db                      SQLite（WAL）
├─ logs/
│  ├─ app-YYYYMMDD.log         pino
│  └─ opencode-YYYYMMDD.log    opencode stdout/stderr
├─ runs/
│  └─ <taskId>/
│     ├─ <attemptId>.jsonl     会话流（消息/片段/工具调用镜像）；任务时间线在 SQLite task_events
│     │  （知识问答每一轮的会话流在 runs/knowledge/<attemptId>.jsonl，v1.1；PPT 的在 runs/ppt/<attemptId>.jsonl，v1.2；Git 工作台的在 runs/git/，团队的成员分析在 runs/team/，v1.3）
│     ├─ preview.log           页面预览的开发服务器输出（v1.3，29 §4.2）
│     └─ browser/<attemptId>/  尝试的截图（v1.3，29 §5.7；知识问答的在 runs/knowledge/browser/<attemptId>/）
├─ worktrees/
│  └─ <projectSlug>/<taskKey>/ 任务 worktree（默认位置，可在设置中改）
├─ excel-output/<对话 id>/      仅表结构或表头模式的 Excel 副本，位于模型会话工作目录外，随对话清理
└─ assistant/                  助手工作目录（v1.1）：会话 directory；files/<对话 id>/ 生成的文件，conversations/<对话 id>.jsonl 消息流
```

各部分的占用与手动清理（旧日志、旧任务的会话记录）见 [37](37-storage.md)。

## 8. 并发与一致性

- 开发会话写入先按工作区真实路径排队，再申请模型额度。只读和不同目录可并行。人工终端和外部编辑器独立运行。委派用业务父子 ID 关联已有对话，成功时在同一事务保存结果和父会话待发消息，父会话不用占槽等待。
- 对话转任务沿用任务创建事务。来源和请求键唯一，生成任务后按已确认的 SHA 准备独立工作区。工作总览聚合现有会话、终端、任务、Git 和队列，不持久化进程占用。

- SQLite 单连接、单写者；多行状态变更放进同一事务。
- 状态变更只通过 `fsm.transition()`，转换表在 `shared/fsm`；非法转换抛 `STATE_TRANSITION_INVALID`。
- Git：同一仓库会改动 refs 或 worktree 列表的操作（worktree add/remove、branch 删除、merge、push）经**每仓库互斥锁**串行；worktree 内部的读写彼此独立。
- 模型额度（D186，`modules/model-slots`）：`scheduler.maxConcurrentAttempts` 是所有使用模型的会话共享的上限。交互的会话（不属于任务的尝试：知识问答、PPT、Git 审查、提交信息、需求拆解、成员分析；助手单轮）向它要额度，用满时先来先得排队（尝试为 `queued`，助手一轮显示排队位置），拿到额度后才建会话、开始计时；任务的规划与节点由调度器在「后台份额」内派发：最多用上限减一（上限为 1 时可用这一个），交互已占的不给，有请求排队时不再派发新的。占用按需计数：等待用户、opencode 重试模型请求（D163）的会话不占；等完继续时不再排队，可能短暂超过上限。桌宠碎碎念不排队，用满时这次跳过（`MODEL_SLOTS_FULL`）。后端关闭时先停止发放名额，再释放活动轮次并关闭运行时。仍在排队的会话来信保留到重启后投递。
- 调度器：后台份额 `backgroundLimit`（计入 `running`/`verifying` 的节点与规划中的任务）、每任务上限 `maxConcurrentNodesPerTask`（另计入等待输入的节点）；事件驱动（任务、节点、尝试、设置、运行时、模型额度变化）触发一次调度，同一时刻只有一次调度在运行，不轮询（D47）；每次调度先把任务占用的数目告诉模型额度，再派发。纯决策函数为 `scheduler.decide.ts`。

- 开发工作区创建、释放和撤销按仓库加锁。释放还核对 Git 登记、目录身份、运行中的对话和终端、未提交内容及被忽略文件。只移除预览过的可重建产物，保留含本地资料的目录。删除对话不释放目录。文件恢复保留逐文件断点，中断后核对已写文件再继续。工作区以外的副作用由原系统管理。
- 撤销区间保留在原始记录中。助手恢复、分叉和跨目录交接使用同一有效历史，先排除已撤销区间再选择最近消息。转任务草稿与提交共用基准解析，开发目录默认读取实际 HEAD，在创建前核对提交和分支。

## 9. 安全边界

- 个人标签以会话、标签和主框架来源绑定授权。切换、撤销或进入登录即失效。静态证据只作为用户核对的附件流转。
- 外部 MCP 由 OpenCode 按目录连接。对话选定工具后才向 Build 开放，子会话受父级范围约束。本机 LSP 诊断与工具清单使用标准协议客户端。Skill 生成沿用无工具文档角色，草稿通过原导入校验，保存与脚本执行分开授权。

- renderer：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、CSP `default-src 'self'`；主窗口禁止导航到应用以外的地址、禁止 `window.open`。
- 凭据（Git 令牌、数据库密码）：经 main 的 safeStorage 加密后存 SQLite（Linux 没有密钥服务时改用主密码，由后端 credentials 模块加密，D167），只在使用时解密；不写日志、不进 DTO、不进 MCP 返回值。
- opencode 会话：`directory` 为任务 worktree；`external_directory: deny`；edit 允许；bash 按角色基线（见 13-builtin-workflows）。
- 执行 MCP：独立令牌；每次调用根据 sessionID 解析到唯一的活动尝试，工具按尝试类型授权。
- Git：所有调用设置 `LC_ALL=C`（D37），参数数组传参。
- 助手 MCP（v1.1）：独立令牌；调用按会话归属到助手对话（执行任务的会话调用不了）；写操作经用户确认；凭据字段不进入工具 schema，凭据只能在表单中由用户输入；助手不能修改「总是允许」、opencode 路径、bash 策略与 worktree 目录（D65），也不能修改信任的 CA 与代理（D164、D165）。
- 通用助手从 `assistant/files/<对话 ID>` 运行，绑定项目只改变业务上下文。项目开发的运行目录取自已选择的工作区，输出与附件仍放在对话数据区。项目配置可能加载本地插件，未信任时只检查来源、文件与 Git 状态。模型探测、原生会话、终端和命令沿用同一信任决定。
- 数据库工具：只读事务（SQL Server 为从不提交的事务）+ 按方言的语句检查 + 行数与超时限制（24 §4）。
- 浏览器（v1.3，29 §5.4）：AI 的标签页只打开任务预览地址与设置 `browser.sites` 允许的网站，只读网站上 AI 发出的写请求与 WebSocket 由 main 在网络层拦下；用户标签页中规则不允许的地址交给系统浏览器；下载、权限请求、文件选择框一律拒绝；不开远程调试端口；工具返回的页面内容在工具说明与提示词中标为数据、不是指令；应用不向页面填写任何已保存的凭据，网站登录由用户在设置里自己完成。助手不能修改 `browser.sites`（D65 的同一思路）。
- 页面预览（v1.3，29 §4）：开发服务器以项目配置的命令在任务 worktree 里运行（与检查命令同一个 shell、`killDescendants`），只监听后端分配的 127.0.0.1 端口；worktree 删除前与应用退出时结束整棵进程树。

- 开发助手的权限上限来自基础角色，切换时刷新会话规则，轮次记下当时的选择。终端由用户控制，输出按对话和终端双重定位。应用控制变量不传给工具进程，托管 OpenCode 运行配置不传给 Bash 和个人终端。

### 统一主会话回合（57 U1）

普通对话、项目对话、开发角色及嵌套会话在助手模块进入同一条执行路径。用户发言和应用消息由 `runTurn` 调度，目录写队列先于模型槽。出队时重新检查连接、项目、当前角色、委派上限和实际目录。会话绑定每轮应用当前原生权限。模型选择、工具准入和授权规则在 `assistant.capabilities.ts`，环境与消息来源在 `assistant.turn-context.ts`，共用提示在 `assistant.prompt.ts`。发送与同会话压缩恢复由 `assistant.turn-request.ts` 共用。应用回传、同伴来信与定时唤醒只携带其业务上下文，不继承上一轮交付、命令或用户授权。

## 10. 角色助手与桌宠扩展（32）

同一后端服务主窗口和 `/companion` 透明窗口，后者使用相同 sandbox/contextIsolation 配置。固定 preload 方法处理显示、拖动、跨窗选择与主窗导航；输入经 shared schema 校验，导航限制当前应用源。业务对话与任务依旧经 HTTP/SSE；通知前态仅用于判重，不构成第二个业务状态源。桌宠位置保存在 userData 的 `companion-position.json`，v2 存储角色锚点（兼容迁移旧窗口坐标），恢复及屏幕变化时保证至少 64px 可见；面板按可用方向展开且不移动角色；启用桌宠时关闭主窗口隐藏，明确退出仍等待后端停止。

preload 通过主进程提供的窗口标记区分 `main`、`companion` 和辅助窗口（`null`）；PDF 导出等辅助窗口不配置桌宠、不参与跨窗会话选择或桌宠提醒。主窗口负责向原生层发出系统通知，桌宠保留自身的可见提醒队列。

`features/companion` 集中提供极光 WebGL 流动／CSS 状态动画／静态降级和鲸鱼 WebM 适配，语义动作与素材解耦；设置默认光球。无新增运行时依赖。临时鲸鱼素材的来源／哈希／使用限制放在 `public/companion/whale`，后续原创替换不改变助手 API。碎碎念通过既有 opencode 客户端新建无工具临时会话，单次超时与取消后清理；不混入持久助手历史。

## 11. 附件与需求验收清单

[30](30-attachments.md) / [31](31-requirements-checklist.md) 的设计约束（精简版）。`attachments` 已在 U-01 加入源码，其余尚未实现。

- `attachments`（U-01 已实现）：保存、校验、正文分页读取（U-02）、引用、清理。只接收所有者（kind + id），读项目文件时依赖 `projects`、`worktrees` 取根目录，不依赖 `tasks`、`assistant`。快照的记录在内容就绪时写入。本地引用在使用时检查文件。`read` 供预览、工具与文档处理员共用，`openOriginal` 按来源打开原件并沿用受限表格检查，消费方在完成或取消后关闭句柄。
- `requirements`：清单版本、逐项结论记录、显示状态纯函数；只依赖底层设施，不依赖 `tasks`、`nodes`、`acceptance`。
- `tasks` 组合二者：绑定附件、编辑时机守卫、物化时追加核验节点（`NodeKind.Verify`）、节点完成时写结论、交付时的清单摘要。`assistant` 在自己的事务里绑定附件。`attempts` 只接收所有者准备好的附件，不反查所有者。
- `nodes`：只有 `NodeKind.Verify` 的检查「只记录不拦截」；其他节点不变。
- 桌面选择、拖放和粘贴的 `File` 由 preload 的 `webUtils.getPathForFile` 取位置。仅桌面界面调用 `attachments.addLocalFile`，无路径时走字节上传。文件管理器使用 `revealInFinder`，不扩大 `openPath` 的范围。
- 不新增 `AttemptKind`、`AcceptanceCheckKind`、`TaskStatus`、调度队列或通用文件服务层。
- 快照使用 `attachments/<id>/original`，本地引用不复制；附件不写进 Git worktree。
- 上传与快照内容读取是认证的二进制非清单路由（与 `attempts.routes.ts` 的会话记录路由同类）；其余为操作清单中的 JSON 操作。

## 内置 agent 派发与会话复用

服务端在 `opencode.dispatch.ts` 按调用用途声明会话生命周期、槽位规则、专职 agent 和清理方式。工作流节点、知识问答等业务模块负责提供提示词、所属对象和上次尝试 ID。派发器决定何时复用、何时新建，会话所属对象负责保存关联。

| 调用用途 | 复用与结束 |
| --- | --- |
| 普通工作流节点 | 每次新的执行尝试创建会话。等待用户回答后继续当前尝试。 |
| 知识问答、PPT、需求拆解 | 同一对象有可用的前次会话时继续，没有时用该对象的首轮上下文开始。计划修订要求延续此前的规划会话。 |
| 应用助手 | 每个助手对话保有自己的会话。 |
| 文档处理、图像分析 | 每次委派使用独立目录与短会话，完成即清理。 |
| 数据库调查 | 每个调查保有独立会话，同一调查的追问串行。父对象删除或数据源授权失效后清理。 |

助手或节点在持有模型槽时发起同步委派，子调用可以使用已核实的父槽，同一父轮次的子调用按顺序执行。父调用停止时取消子工作。独立调用遵循自己的槽位策略。

## 项目登记与任务检出（57C）

项目模块区分历史记录 `getRecord` 和现场仓库 `getRepository`。后者检查真实目录是否属于其他受管检出。只展示元数据时不读取别名所指仓库的分支或远端。正式任务的树与对照副本由 worktrees 验证，预览在进程启动前再次核对。项目预览试跑与助手按物理目录共享写占用。升级时先验证旧任务登记，再恢复依赖这些目录的工作。

## 应用操作与工作树（57C）

`OperationContract` 明确哪些项目字段可由会话补齐。助手按业务对象、明确目标和同项目绑定取得位置，随后复用原业务预检与授权。HTTP 不引用会话默认值。

`development.resolveCheckout` 核实项目、工作区信任、物理目录、Git 登记、实际分支和提交。主回合、确认、交付与工作台共享解析。改引用时先取仓库锁，再即时尝试取得所需目录的写权，争用时报告忙碌。当前回合可复用已有写权，命令结束后才能移交。执行上下文只从服务端取得发起者和复核函数。

### 工具发现、投影和预算（57）

业务定义只在 `assistant.tools` 注册。由同一输入 schema 导出工具目录和错误修正定义，`assistant.tool-guides` 关联内置方法和业务分组。入口选择与授权独立，目录、调用和预算复用当前角色的允许集合。MCP 接收时核实会话、真实操作与参数，`opencode.tool-projection` 在转录、消息卡、用量与协作历史之前关联原生事件。前端和插件不解释业务载荷。原生压缩继续使用原通道的调用和结果。

`opencode.tool-meter` 按模型、目录、原生会话规则、角色、外部授权和实际注册版本计算请求成本，显式计入模型收到但当前专员无权调用的定义。续接和用户必读包复用本次估算，目录缓存失败可重试。原生进程重启时由应用比对归属、模型、交接边界和上次工具计量，插件核对该次请求的最后一条输入。缺少依据时按当前窗口重新估算，历史账单原样显示。Git 审查的占用从准备覆盖到尝试生命周期，领取模型槽位时复核授权与工作树。报告读取依赖保存的来源，未提交证据另查工作区是否仍可用。

### 执行节点和主会话的原生权限

执行 MCP 从注册表和本次尝试的权限推导 `attemptRestrictions`。创建与恢复时只补缺少的拒绝规则。提交仍由服务端核对本次尝试、工具和允许的阶段。PPT 两阶段复用物理会话，其定义取两阶段并集。真实工具字节计量沿用同一物理权限与当前阶段的业务范围。

OpenCode 1.19.0 的会话更新追加权限规则。主会话每次对照原生权限末尾是否仍与本轮完整范围相同。有变化才按原顺序追加本轮规则。不能用消息级 `tools` 代替，否则会覆盖原有 Bash 和目录约束。

链接的工作树须双向对应，目录与控制文件的物理身份不变仍可能被原地改写。依据 Git 的登记文件核实共同目录及回链，发送原生提示前重新解析本轮检出，变更分支或提交后不得沿用先前上下文。仅编辑工作文件不改变本轮目标。

## 专员的输入与产出（57C）

`boundCheckout` 只绑定业务对象需要的实时项目来源。程序扫描、排队、原会话续问与引用原文都核对最初的登记和物理目录，启动时再次检查分支。专员在原尝试取得模型名额时记录实际位置。文稿的资料对象先提供项目归属，正文和网页在实际执行时创建快照。设计增量保持原有冻结目录，数据库与网页按原来的连接授权。

### 委派操作与查询范围

助手在业务输入通过校验后，依契约 ID 对照 `assistant.delegated-catalog`。按实际委派项目、对象关系及必要的检出身份限制查询和控制。补齐的集合项目和交付目标写入原确认记录，审批续跑先复验角色及祖先上限，再取最新对象关系，沿用原业务动作、关联、审计与工作区检查。读取工作流、设置或全局时钟不推导目录。浏览器、会话通信和附件仍由既有专用处理器校验。

任务执行、验收和交付通过工作树服务核对当前检出。组合根注入任务仓库的批量项目与基准查询，工作树模块不反向依赖任务服务。双向 Git 登记由会话、试运行和任务复用。调度出队、原生会话绑定、权限答复与实际命令执行分开检查，不缓存“已授权”作为后续执行凭据。

### 按需使用业务操作

`assistantProjectStarts` 统一列出从会话发起的正式工作。助手输入定义仅对这些操作放宽项目字段的必填约束，后端先核实或补齐，再读取默认基准与工作流。审批及实际执行仍接收完整业务参数。

主会话保持短协议和工作环境。服务端从同一注册表中选择常用直连项，其他操作经 `app_tools` 取得当前角色可见的指南和原 Zod 定义，由 `app_call` 进入同一执行链。原生会话不再加载第二份内置目录。手选方法和按需查询都使用当前角色的可见操作，跨轮不保存目录授权。应用外 MCP、执行专员和 `user_skill` 保留各自的授权路径。

### 主会话的请求余量

技能预载与续接说明共用每次请求的固定开销。工具来自执行时的可见定义，静态协议复用上下文详情的角色提示，媒体只计当次实际直传的图片。既有历史媒体沿用原统计。原始请求保留，余量不足时缩短续接说明或提供技能读取入口。

### 子会话与回执（57）

`session_spawn` 和旧的在途委派共用助手开发会话、来源解析及授权。项目、工作区和隔离基准由服务端取得。共享写入先排目录，再占模型槽。整组停止沿父子关系穿过已结束节点。祖先权限变化和删除不能提高活动后代的权限。

同步请求完成时，先按会话和原生请求 ID 核对最终答复。按片段 ID 与已写偏移补齐可见文字，已确认片段不再接受迟到的流式增量。工具结果、用量和权限沿用各自的事件归属。

回合结束、委派结果和自动回信共用同步事务，投递在提交后唤醒。主动投递以原生会话和调用 ID 区分重放。接收端只消费这次实际提交的消息，已有本次请求的业务调用也可证明收到。旧委派仍随下一轮父级发言交付。合回使用原登记、派生提交和目标检出，持有仓库及双方写锁时重查变更。

### 主会话回合准备

会话服务协调模型槽、工作区队列和回合状态。原生授权、对话文件与受限表格、续接、输入组装分别由 `assistant.permissions`、`assistant.output-files`、`assistant.continuations`、`assistant.turn-content` 负责。续接使用历史模块的有效序号过滤。命令按用户选择固定版本与执行位置，展开后按实际正文和图像估算，发送和恢复共用原生请求入口。

### 开发会话的环境展示

主输入区和业务页侧栏共用 `WorkingEnvironment`。分支与差异沿用当前对话的工作区查询，打开详情和交付时重取。占用使用现有活动接口。项目主目录按核实过的直接工作区汇总，同一项目的独立目录各自展示。新建与切换复用角色目录、有效模型和推理档位，换项目清除前一个项目的摘录和临时选择。

### 外部 MCP 的连接与授权

OpenCode 持有外部连接、登录和执行状态。应用按工作区与服务来源登记配置摘要。一轮请求只允许使用在本轮准备时已经授权，且发送时仍能核实目标与工具归属的交集。复核沿活动委派检查上级。工具同名时只剔除无法确定归属的项。预算使用本轮可见定义，避免再连一次服务。独立 SDK 与原生连接的行为差异见[协议实测](design/unified-main-agent/external-mcp.md)。

## 远程服务器工作台（62）

`modules/ssh` 按服务器复用已验证的连接。个人终端、共享终端、独立命令和文件操作各用独立的 SSH 通道。远程编辑复用 SFTP 传输与原选择核对，跨环境比较并行读取原文件，编辑草稿与本地工作区隔离。助手在执行端按所属对话核实选择与连接，提供可读原件和落盘位置。SFTP 逐块读写，流量由另一端回执控制。状态通知复用 SSE，客户端进入目标页签时才订阅实际输入、回显和字节进度。详见[服务器接口](11-api.md#ssh-服务器工作台62)。
