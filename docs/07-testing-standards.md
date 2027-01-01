# 07 · 测试规范

## 1. 原则

1. **测试行为，不测实现。** 断言外部可观察的结果（返回值、状态、写入的数据、发出的事件、文件系统与 Git 状态），不断言内部调用次数和私有函数。
2. **少而有效。** 一个行为在最合适的一层测一次。不为凑覆盖率写测试，不在三层重复测同一件事。
3. **真实依赖优先。** SQLite、Git、文件系统用真的（临时目录）；只有 AI（opencode/模型）和第三方 HTTP API（GitHub/GitLab）用假实现。
4. **缺陷先写失败的测试。** 修复缺陷时先写能复现根因的测试（修复前失败），再修代码。
5. **稳定是硬要求。** 不允许 sleep 等待、不允许测试重试；出现不稳定的测试按缺陷处理，找根因。

## 2. 测试分层

Node 24 的集成测试进程暂用 `--no-wasm-code-gc`：Office 源码 worker 退出时触发过 V8 的 WASM 包装器回收崩溃（[nodejs/node#66366](https://github.com/nodejs/node/issues/66366)）。参数只在 Vitest 的 int 项目传入，不改变安装包；Node 24 纳入 [#66376](https://github.com/nodejs/node/pull/66376) 的修复后移除。测试仍执行全部用例，不加重试。

| 层 | 工具 | 对象 | 依赖 | 位置 | 命令 |
| --- | --- | --- | --- | --- | --- |
| 单元 | Vitest | 纯逻辑：状态机表、计划校验、调度决策函数、git 输出解析器、配置生成、检查点解析、错误映射、主题对比度 | 无 IO | 被测文件旁 `*.test.ts` | `pnpm test` |
| 集成 | Vitest | 模块 service 与 HTTP/MCP 接口：从 API 或 MCP 调用到数据库与 Git 结果 | 真实 SQLite（临时文件）、真实 git（临时仓库）、Docker 中的真实 MySQL（项目数据库，需本机 Docker；PostgreSQL、openGauss、SQL Server、Oracle 可选，24 §7）、FakeOpencode、假 Hosting 服务 | `*.int.test.ts` | `pnpm test:int` |
| opencode 集成 | Vitest，标记 `@opencode` | runtime 托管、配置注入、插件、事件解析 | 本机真实 opencode 1.19.0。运行时用例可只启动、读配置、建会话、发 `noReply` 消息。`mcp.bridge.oc.test.ts` 会使用真实 `TEST_MODEL`（默认 `opencode-go/deepseek-v4.1-flash`，可用 `AW_OC_TEST_MODEL` 指定），需有相应登录和可用额度。需要 opencode 运行工具但不必调用模型的测试（如 `opencode.permissions.oc.test.ts` 检查 bash 规则在真实 opencode 上的判定，`opencode.ripgrep.oc.test.ts` 在离线环境分别检查执行者的原生 skill 与主会话的目录、指南和业务操作定义），用测试内的本地 OpenAI 兼容服务按脚本返回工具调用（opencode 内置 `@ai-sdk/openai-compatible`，经 `OPENCODE_CONFIG` 指向的临时配置注册）。测试文件串行运行（`fileParallelism: false`）。每个文件托管自己的 opencode。共用数据库并发启动可能报 `database is locked`。应用临时目录与原生会话库分别隔离，运行前可将 `OPENCODE_DB` 指向专用临时文件 | `*.oc.test.ts` | `pnpm test:oc`（先构建插件） |
| E2E | Playwright | 关键用户旅程（§5） | 浏览器模式：后端 + FakeOpencode，后端托管构建出的前端（不经 Vite 开发服务器，17 §4.1）；后端由 global setup（`e2e/global-setup.ts`）启动，监听系统分配的端口并回报，多个 worktree 可同时运行（`AW_DEV_API_PORT` 可指定端口，D78）；Electron 模式：打包产物 | `e2e/` | `pnpm e2e` / `pnpm e2e:electron` |
| live | Vitest，标记 `@live` | 真实模型跑内置流程 | 真实 opencode + 模型 + 示例仓库 | `live/` | `pnpm test:live`（手动，不进 CI） |
| 性能 | Playwright（`playwright.perf.config.ts`） | M6-02 的三项实测：20 节点计划画布的帧率、5 MB 会话流的首屏时间、10 个并发任务时的帧率与长任务；只输出数字到 `perf-results/`（不提交），不作通过/失败门槛 | 生产构建的前端 + 开发模式后端（FakeOpencode） | `e2e/*.perf.spec.ts` | `pnpm perf`（手动） |

## 3. 每一层测什么、不测什么

### 3.1 必须测

- 每张状态机转换表：每个合法转换至少一次、代表性的非法转换。
- `validatePlanGraph` 每个问题子码。
- 调度决策：并发上限、依赖、失败后停止派发、推导任务事件。
- 每个 API 端点：一个成功路径 + 该端点特有的错误码（不重复测通用的 401/400 机制，那由 core 的测试负责一次）。
- 每个 MCP 工具：一个成功路径 + 工具特有的错误码 + 允许的尝试类型限制。
- 每个 opencode 结束条件（12 §4.2）。
- Git 相关：worktree 创建/删除、三种合并策略、冲突、主工作区保护、并发。
- 每个修复过的缺陷：一个回归测试。

### 3.2 不要测

- 框架与库的行为（zod 能否校验、React 能否渲染、Drizzle 能否插入）。
- 仅做转发的薄层（route → service 的透传本身；它们由集成测试经接口覆盖）。
- getter、类型定义、常量值本身。
- 同一逻辑在单元、集成、E2E 各测一遍。
- 整页 DOM 快照、像素对比（截图只用于人工走查，不做断言）。
- 「调用了某 mock 几次」这种实现细节（除非调用本身就是外部可观察的行为，如「向 opencode 发送了答案消息」，此时断言 FakeOpencode 收到的内容）。
- 为不可能的输入写的测试（类型系统已排除的情况）。

### 3.3 快照

只允许用于「输出本身就是产物」的场景：生成的 opencode 配置对象、生成的状态机 Mermaid、提示词模板渲染结果。快照文件须评审。

### 3.4 本机 OpenCode 复用（D239）

使用 `pnpm test:oc:reuse`。这个测试组只收录本机脚本模型的用例，使用独立 HOME、服务配置、数据库和临时凭据。用 `pnpm test:oc opencode.permissions.oc.test.ts` 等指定文件可对照自管模式。

- 测试先启动 OpenCode，再由 AW 连接。权限、技能、委派、主会话角色切换与授权、审查指南、浏览器截图、执行工具清单和上下文恢复沿用自管用例的业务断言。对照模型实际收到的工具、上下文投影和预算。复用时保留项目原生压缩的 `auto` 和 `prune`，自管时按 AW 上下文引擎设置判断。
- 用服务密码和原有插件核对请求头、工具和 Skill 的隔离。等原生请求抵达脚本模型，让 AW 完全退出，再返回结果。原会话须能收到回复、继续对话，原终端保持可用。另测重连、切换托管和服务首次加载目录时启动桌面替身。
- 在测试进程内把默认端口指向隔离的随机端口，验证默认账号直接连接、重连、认证失败后重启等待手动输入、修正密码和清除。免密服务、其他端口和非 Basic 认证不应收到预设。禁止连接开发者实际使用的端口。
- 两种启动方式均验证第三方 MCP 的授权、回执、取消与重连。另一个客户端在同一目录替换同名动态 MCP 后，继续发送、连接、断开、重连与退出均不得操作替代服务。分别覆盖已连接和已停用的目标，以及 AW 正常控制的 stdio 与 HTTP 两种传输。
- 在同一个普通对话中开启及关闭离线设置，检查脚本模型实际收到的工具清单和原生权限数量。覆盖离线创建的对话、宿主限制和连续多轮发送。对需要确认计划的任务，用原生规划会话连续执行离线及在线重新规划，核对实际工具清单。
- 复用与托管分别使用相同和独立的会话库，验证旧对话续聊。跨库时保留原绑定，确认从本地可见历史分支、切回后继续原对话。浏览器覆盖两种恢复入口和草稿保留。
- 只中断 AW 的事件流，让 OpenCode 及其工作目录继续运行。重连后在原会话实际调用内置工具，再确认正常释放后由其他客户端登记的同名工具不会被接管。

常规 Electron 走查设置 `AW_OPENCODE_MANAGED_ONLY=1`，避免接手开发者的本机服务或安装插件。macOS 启动冒烟在桌面进程初始化前启用模拟钥匙串，避免临时 HOME 请求登录授权。真实系统钥匙串须独立验收。

## 4. 假实现与测试工具

| 名称 | 位置 | 说明 |
| --- | --- | --- |
| `FakeOpencode` | `packages/server/test/fakes/fake-opencode.ts` | 实现 `OpencodeClient` 接口；`fake.enqueue(script()…, match?)` 为之后发给会话的消息排一个回合（`match` 按会话标题、agent、目录的子串选会话，第一个匹配的脚本生效）：`edit(file, content)`、`text(…)`、`think(…)`（流式的思考片段）、`callTool(name, args)`、`callAppTool(name, args)`（助手 MCP）、`ask(...)`、`requestPermission(...)`、`hang()`（一直工作直到被中止）、`usage(input, output)`（本回合结束时报告的 tokens，默认 100 / 20）、`error(name, message, { idle? })`（`idle: false` 时报错后不再发空闲事件），回合结束即空闲（没有排脚本的消息直接空闲）；真实写 worktree 文件、真实通过 MCP 调用后端（注入 `__aw_session`）。可断言 `sessions`、`prompts`、`toolCalls`、`aborts`、`permissionReplies`；`crash()` 模拟运行时消失；`failNextPrompt()` 让下一次发消息失败（`OPENCODE_REQUEST_FAILED`）；`settled()` 等待已开始的回合放完。浏览器 E2E 中后端以 `AW_FAKE_OPENCODE=1`（仅开发模式）使用它，spec 经开发接口 `POST /api/v1/dev/fake-opencode/scripts` 排回合（按项目的 worktree 目录匹配，互不干扰）；`createTestApp({ dataDir, fake })` 复用同一个 FakeOpencode 模拟后端重启 |
| `FakeHosting` | `test/fakes/fake-hosting.ts` | 本地 HTTP 服务模拟 GitHub/GitLab 用到的少数端点（`tls` 选项改为 HTTPS，`host` 指定地址里的主机名，D164）（读仓库、建 PR/MR、按分支查找打开的 PR/MR、GitHub GraphQL 审查讨论、GitLab 讨论），只认一个令牌；`createTestApp({ hosting: fake.endpoints })` 指向它；断言 `pullRequests`；`failNextPullRequest(status)` 模拟平台报错；`addReviewThread(head, …)` / `addComment(head, …)` 扮演审查者、`closePullRequest(head)` 模拟 PR 已合并或关闭（21）。浏览器 E2E 中后端以 `AW_FAKE_HOSTING_TOKEN` / `AW_FAKE_HOSTING_REPO`（仅开发模式）使用它，spec 经开发接口 `POST /api/v1/dev/fake-hosting/review-threads`、`/comments` 添加意见 |
| `startMysql()` 等 | `test/helpers/db-containers.ts` | 用 Docker 启动一个数据库（随机本地端口、空库 `shop`），等它可以连接（日志中的就绪行；openGauss 的日志写文件，改为等 Docker 健康检查通过的事件）后返回连接参数、`exec(sql)`（管理员身份）与 `stop()`：`startMysql`（MySQL 8.4；可传 `createTestCertificates` 的结果，换用测试 CA 签发的服务器证书）、`startPostgres`（17.6，开 TLS，用镜像的 snakeoil 自签名证书）、`startOpenGauss`（7.0.0-RC3，只用 sha256 认证）、`startSqlServer`（2022，自生成证书）、`startOracle`（Oracle Free 23.26.4，`shop` 用户在 `FREEPDB1` 服务，经镜像 `sqlplus` 播种）；数据库集成测试在 `beforeAll` 中启动一次。镜像需先 `docker pull`（`DB_IMAGE`）：MySQL 必需，其余没有拉取时 `imageAvailable` 打印 `docker pull` 命令、相应用例跳过。Oracle 集成测试另需 Java 与已编译的桥接类（`node scripts/prepare-oracle-jdbc.mjs`）及本机 Maven 仓库中的 `ojdbc8-23.26.4.0.0.jar`，CI 在 Linux 上通过 Maven 下载并缓存该驱动 |
| `createTestCertificates(hosts, { extendedKeyUsage? })` | `test/helpers/tls.ts` | 用 openssl 命令行生成一个测试 CA 与它为 `hosts` 签发的服务器证书（企业 CA 的替身，D164；`extendedKeyUsage: 'clientAuth'` 造出不能用于服务器的证书），返回目录与 PEM |
| `createGitHttpServer({ root, tls, host? })` | `test/helpers/git-http.ts` | 以 `git http-backend` 提供 `root` 下裸仓库的 HTTPS 智能协议（允许推送），证书由测试 CA 签发；git 推拉用应用的 CA 与代理的集成测试用它（D175） |
| `createTestProxy()` | `test/helpers/proxy.ts` | 只做 HTTPS 隧道（CONNECT）的 HTTP 代理，记录每次的目标；任何主机名都连到本机，测试用只有经代理才能解析的主机名验证请求确实走了代理（D165） |
| `makeZip(parts)` / `minimalXlsx(sheetData)` | `test/helpers/zip.ts` | 手工拼出的 zip 与最小的 Excel 工作簿：解压后大小作假的 zip 炸弹、不是 Office 的 zip、超过单元格上限的工作表（39 §14）；真实软件保存的样本在 `test/fixtures/office/`（见其中的 README） |
| `createTestRepo()` | `test/helpers/git.ts` | 在临时目录建 Git 仓库，带初始提交，可选远端（本地 bare 仓库） |
| `createChromiumHost()` | `src/modules/browser/host.chromium.ts` | 浏览器集成测试的宿主：真实 Chromium（playwright-core），`createTestApp({ browserHost })` 注入；页面快照的单元测试输入是从 Chromium 录下的无障碍树 `test/fixtures/browser/orders.ax.json`（对应 `orders.html`），不手编 |
| `e2e/fixtures/browser-host/main.cjs` | — | Electron 中运行真实的 main `browser.ts`（Electron 自带的 Node 直接加载 TypeScript）加本地 HTTP / WebSocket 服务，代替后端发 `browser.request`；`browser-host.electron.spec.ts` 经 `app.evaluate` 驱动，不需要构建应用（29 §14，B-04） |
| `e2e/fixtures/user-preview/main.cjs` | opencode、系统凭据 | 独立临时数据的真实后端、原生 `WebContentsView`、构建后的 preload 和 renderer。凭据端口固定回复系统存储不可用，避免欢迎页访问本机钥匙串。真实凭据存储由 J42 单独验证。`user-preview.electron.spec.ts` 验证首次检测后可进入助手、用户预览、原生快捷键、助手浮层隐藏/恢复、真实文字读取、离开页签解绑。`browser-https.electron.spec.ts` 通过本地跳转验证内网登录站点的证书提示、拒绝同名无关 CA、追加 DER 证书后在原标签页刷新。另验证临时信任前可取消、核对指纹后只信任当前主机的该证书、换证和重启后重新询问。先 `pnpm build`；不使用用户工作区或现有数据库 |
| `createTestApp()` | `test/helpers/app.ts` | 启动后端（临时数据目录、随机端口），返回类型化 API 调用 `call(op, input)`、`mcpUrl`、FakeOpencode；`realOpencode: true` 用于 `@opencode` 测试；MCP SDK 客户端见 `test/helpers/mcp.ts` |
| `build.*()` | `test/builders/` | 最小测试数据构造器，只填测试关心的字段，其余用合法默认值 |
| `waitForEvent(type, predicate)` | `test/helpers/events.ts` | 订阅 event-bus 等待事件，带超时（默认 20s，慢的 CI runner 与 Windows 上一个任务要几秒）；**替代一切 sleep** |
| git 环境 | `test/setup/git-config.ts`（int 项目的 setupFiles） | 集成测试中的 git 不读开发者的全局与系统配置，且不猜测提交者身份（`user.useConfigOnly`）：结果与全新 CI runner 一致；需要身份的地方必须显式给出（后端用 `BACKEND_COMMITTER`，测试仓库用 `createTestRepo` 的身份） |
| `FakeClock` | `test/helpers/clock.ts` | 注入时钟，测试超时与 nudge 逻辑，不真实等待 |

后端代码中需要时间的地方（超时、时间戳）通过注入的 `clock` 获取，不直接调 `Date.now()` / `setTimeout`，以便测试控制。

## 5. E2E 旅程（只做这些）

| # | 旅程 | 模式 |
| --- | --- | --- |
| J1 | 选项目 → 新功能流程 → 输入需求 → 开始 → 结果卡显示改动与检查通过 | 浏览器 |
| J2 | AI 阻塞提问 → 需要你处理中作答 → 节点继续 → 完成 | 浏览器 |
| J3 | 权限请求 → 允许一次 → 继续；下一步的 bash 请求 → 卡片提示将记住的模式 →「总是允许」→ 项目详情「总是允许的命令」中可见并撤销（D101） | 浏览器 |
| J4 | 检查命令失败 → 自动重试成功；另一节点预算耗尽 → 任务失败 → 用户重试 → 完成 | 浏览器 |
| J5 | 合并到 main（squash）→ 主分支有提交、worktree 已清理、任务已完成 | 浏览器 |
| J6 | 两个任务改同一文件 → 第二个合并冲突 → 交给 AI 解决 → 合并成功；另有三任务版（01 §5 第 3 条）：三个任务同时运行（各自等待一个权限请求）、各自分支与工作区，依次合并，第二、三个冲突交给 AI 解决 | 浏览器 |
| J7 | 开启确认计划 → 编辑计划（在连线上加步骤）→ 确认 → 按新计划执行 | 浏览器 |
| J8 | 复制内置流程 → 修改 → 用它跑通一个任务 | 浏览器 |
| J41 | 「让 AI 拆解」的可选流程（34 §5.1，`task-initiative-breakdown.browser.spec.ts`）：展开「可选流程」默认勾选新功能开发、详细设计等，不勾代码审查；全部取消时「开始」不可用并说明；勾选补单元测试与代码审查后开始，需求计划的 `allowedWorkflows` 按流程顺序为这两项 | 浏览器 |
| J40 | 自定义组合模板（34 §15.6，N-11，`initiative-templates.browser.spec.ts`）：需求计划页「存为模板」打开预填的新建页，缺 `{{requirement}}` 时列出问题、不能保存，改出占位符后保存 → 列表里是「自定义」、阶段链正确；复制内置「设计后开发」→ 名称带「（副本）」→ 保存 → 删除；主页「直接开始」面板的「自定义」下有自定义模板，选中切到「开始 · 模板名」 | 浏览器 |
| J39 | 在复制的「修 Bug」里插入「清理告警」的步骤（对话框不列自己与 AI 规划的流程；`fix` 重名成 `fix_2`）→ 保存后模板为 locate → fix → inventory → fix_2 → 用它跑通四个步骤（34 §15.7，N-12，`pro-workflow.browser.spec.ts`） | 浏览器 |
| J9 | 统一界面切换全部主题（含主页的「开始任务」模式与主页对话（28）、新建批量任务、批量视图与其确认对话框、批量任务列表，新建定时任务、定时任务页与删除对话框、定时任务列表、修改页，会话流的「正在思考」、上翻后「回到最新」、步骤结束后收起与展开，25），全部页面（含 Git 工作台的提交详情、AI 审查、改动、分支、合并与推送对话框，添加项目时为没有 Git 的目录初始化的确认 `projects-git-init`，D153）可打开无报错、无对比度（axe `color-contrast`）与横向溢出问题（1280 宽）；每套主题一个用例（标签 `@walkthrough`，CI 按主题分片），截图写到 `screenshots/walkthrough/<主题>/`（不提交，`AW_WALKTHROUGH_DIR` 可改）供人工走查（`walkthrough.browser.spec.ts`，M6-01） | 浏览器 |
| J10 | 打包应用：引导页 → 添加项目 → J1 精简版（修 Bug，示例仓库 `ts-stats`）；运行中退出重开 → 任务继续完成，被打断的尝试为 `interrupted` 且步骤重跑。真实 opencode 与测试模型 `TEST_MODEL`（生产包里没有 FakeOpencode），每次用全新的用户数据目录；`AW_E2E_EXECUTABLE` 指向打包后的可执行文件（如 dmg 挂载副本） | Electron |
| OF-08 至 OF-10 | [Excel 脚本](39-office-files.md#18-excel-批量脚本)。上传、切换可见性、试算、下载宽表、保存并重绑模板。另用独立 Electron 用户目录、真实模型、示例 Skill 和 Java CLI 核验审批和回填 | 浏览器与 Electron |
| J11 | 对助手说开始任务 → 确认卡片 → 任务运行（v1.1，`shell-assistant.browser.spec.ts`；同文件另有主页建议 → 对话显示在主页、`open_page` 带用户离开时面板接着显示对话（D112）、「总是允许」→ 设置页撤销、确认卡片参数为名称与中文标签、面板浮层不改变页面宽度、reduced-motion 下开合的冒烟；J9 另截助手的对话、工作中、欢迎与操作详情展开状态，D84；助手画图见 J36） | 浏览器 |
| J12 | 知识问答：提问 → 研究过程（检索、读取）→ 带引用的回答 → 点击引用看原文（高亮、下一处、Esc）→ 续问 → 对话记录中回到对话（v1.1，`project-knowledge.browser.spec.ts`；FakeOpencode 的 `tool` 步骤报告只读的原生工具调用） | 浏览器 |
| J13 | 对助手提问 → 研究中、启用来源与授权入口 → 已回答、摘要和引用数 → 点数字引文看原文 → 卡片「打开」保留轮次和引用。`project-knowledge.browser.spec.ts` 覆盖主流程，`conversation-cards.browser.spec.ts` 覆盖分屏处理授权、按轮次和文稿页定位、删除态及五主题走查（[60](60-conversation-cards.md)） | 浏览器 |
| J14 | 知识问答流式回答与模型：草稿出现、引用编号「待核对」不可点 → 提交通过后变为可点击的引用；换模型续问，对话与对话记录显示各轮模型（v1.1，`project-knowledge.browser.spec.ts`） | 浏览器 |
| J15 | Electron 启动冒烟（`launch.electron.spec.ts`，`pnpm e2e:smoke`）：窗口先显示打开动画（点击跳过，D113），构建后的应用启动后端、显示引导页（各项检测有结果）、前端把主题与动画开关写入 `launch.json`、正常退出（main 等后端停止 opencode 后退出）；另用真实 TCP 转发与默认会话预连接复现退出等待环，确认未发送请求的连接也随应用退出释放。不需要 opencode 与模型，三平台 CI 运行（17 §4.1） | Electron |
| J42 | Linux 凭据存储（D167，`credentials.electron.spec.ts`，随 `pnpm e2e:smoke`；非 Linux 跳过）：构建后的应用在 xvfb（没有桌面环境）下，没有 Secret Service 时引导页「凭据存储」为「不可用」→ 设置主密码 → 已就绪 → 重启后「已锁定」→ 解锁 → 已就绪；CI 另在 D-Bus 会话里解锁 gnome-keyring 后以 `AW_E2E_SECRET_SERVICE=1` 运行：不经 Playwright 的 Electron 加载器（它会追加 `--password-store=basic`，应用当作用户的选择保留，所以其他 Electron E2E 都用 `basic`），直接启动构建后的应用并经 CDP 连接窗口，「凭据存储」为已就绪（系统密钥服务）；去掉开关时同一用例失败（实测）；另一例不限平台（D178）：经 API 设置主密码并添加项目，重启后页面顶部有锁定提示条，主密码不对时提示条内报错，解锁后提示条消失；数据库对话框保存得到 `CREDENTIAL_LOCKED`（经 `page.route` 模拟）时，错误下的解锁不会再次提交对话框的表单 | Electron |
| J16 | 质量与用量：FakeOpencode 造任务后，摘要本周三个数、详情用量与质量的数字正确；钻取失败原因 → 任务列表 → 任务页；全部主题切换无报错（v1.1，`task-insights.browser.spec.ts`） | 浏览器 |
| J17 | 批量任务：主页「补单元测试」的「批量」→ 在目录树中选 3 个目录（按行输入页显示同样的目标）→ 创建 → 三个任务各自跑完到待合并 → 「合并全部待合并的」确认 → 主分支 3 个提交、批次「已全部结束」（v1.1，`task-batch.browser.spec.ts`，20） | 浏览器 |
| J18 | PR 审查意见回流：修 Bug 任务创建 PR → 审查者在 PR 上留下讨论与评论 → 结果卡「取回审查意见」（默认全选）→ 取消一条、填补充说明 →「让 AI 按意见再改改」→ 回到待合并、主按钮为「推送到 PR」→ 推送 → 远端同一分支有 AI 的修改、主分支不变（v1.2，`task-review.browser.spec.ts`，21） | 浏览器 |
| J19 | 定时任务：主页「补单元测试」的「定时」→ 每周一、五 03:30 → 创建 → 「立即运行一次」→ 任务到待合并，「需要你处理」的条目注明来自该定时任务 → 合并 → 暂停后显示「已暂停」（v1.2，`task-schedule.browser.spec.ts`，22；到点运行、补跑、跳过与失败暂停由集成测试用 FakeClock 驱动） | 浏览器 |
| J20 | PPT：项目页「做成 PPT」→ 写要求、加一段文字、指定 3 页 → 生成大纲（AI 的理解）→ 改一页、删一页、加一页 → 确认制作，三页依次出现 → 手改要点、预览同步 → 让 AI 改本页 → 恢复上一版 → 换风格（页面底色即时变化）→ 导出 PowerPoint（下载的 .pptx 有 3 张幻灯片与讲稿）→ 放映翻页与 Esc → 打印视图每页一张（v1.2，`ppt.browser.spec.ts`，23） | 浏览器 |
| J21 | 更多数据库：添加 PostgreSQL 连接（类型切换后端口变为 5432）→ 测试连接显示服务器版本 → 浏览表结构看到表与列注释 → 项目详情关联 → 知识问答勾选数据库，研究员（FakeOpencode）调用 `db_query` 并引用 → 打开引用看到在 PostgreSQL 上重新执行的行（v1.2，`pro-databases.browser.spec.ts`，24 §7；没有 `postgres:17.6` 镜像时跳过） | 浏览器 |
| J22 | 会话流：步骤运行中抽屉「过程」的盒子展开、思考收起为「思考了 N 秒」可展开、等待权限 → 内容在固定高度内滚动并贴底 → 上翻后「回到最新」、点击回到底部 → 允许后步骤结束，过程收起为一行摘要（结果 · 思考 1 段 · N 个动作），展开后连续的读取折叠成组 → 完整步骤页各次尝试纵向排列、已结束的收起、长指令不横向溢出；知识问答研究过程卡里「正在思考」与阶段 → 停止后收起、展开仍有思考（v1.2，`stream.browser.spec.ts`，25） | 浏览器 |
| J23 | 画布（26）：编辑计划 → 点两步之间连线上的 + 插入步骤（与两侧相连）→ 滚动到图外后继续编辑这一步，视野不被拉回 → 「适应画布」，全部步骤回到画布内 → 用 − 删除后前后自动相连 → 撤销 → 保存为新版本（`pro-plan.browser.spec.ts`） | 浏览器 |
| J24 | Git 工作台：改动视图暂存 →「AI 草拟」提交信息 → 以用户身份提交 → 新建分支并切换 → 再提交 → 分支的「AI 审查」（FakeOpencode 提交一个问题）→ 点问题位置，diff 定位到该行 → 切回 main，压缩合并该分支 → 推送确认列出提交 → bare 远端 main 与本地一致；另一用例：工作台合并冲突 →「交给 AI 解决」开出合并任务 → AI 解决 → 结果卡合并 → main 有两边的改动（v1.2，`pro-git.browser.spec.ts`，27） | 浏览器 |
| J25 | 主页以助手为主（28，D111–D112）：主页上 ⌘J 聚焦输入框 → 让助手开始任务 → 主页消息流中的确认卡片 → 确认 → 导航卡片与任务列表出现该任务 → 卡片「打开」→ 任务页，面板显示同一对话 → 回到主页对话移回主页、面板收起（`shell-assistant.browser.spec.ts`）。浏览器 E2E 没有 Electron 的打开动画，不受其影响；动画由 J15 覆盖 | 浏览器 |
| J26 | 页面预览与网站（v1.3，29 §8.5–§8.6，`project-preview.browser.spec.ts`）：项目页填写启动命令与关键页面 → 保存、刷新后仍在 → 试运行显示「已就绪」与日志末尾 → 改成会退出的命令再试运行，显示错误与日志末尾；设置「网站」添加规则、改为可操作、上移 → 保存 → 刷新后顺序与权限不变；浏览器版提示登录窗口只在桌面版、没有已登录的网站。E2E 的后端把 `HOME` 换成临时目录，全局启动因此显式设置 `PLAYWRIGHT_BROWSERS_PATH`，开发用的浏览器宿主才找得到浏览器 | 浏览器 |
| J27 | 放置的标签页与浮层（v1.3，29 §8.1，`overlays.electron.spec.ts`）：构建后的应用（全新用户目录，经 API 加一个项目）→ 设置「网站登录」打开本地网站，窗口多一个视图 → ⌘K 打开时视图离开窗口，Esc 关闭后回来 →「完成」后视图移除、应用正常退出。不需要 opencode 与模型 | Electron |
| J28 | 任务页预览（v1.3，29 §8.1–§8.2，`task-preview.browser.spec.ts`）：AI 的会话打开预览的页面 → 任务页「预览」页签：浏览器版提示在桌面版显示、底栏「运行中」→ 选「AI：定位根因」看到动作列表与画面（图片确实解码）→ 停止预览后显示「预览已停止」→ 改成会退出的启动命令后「重新启动」→ 启动失败画面（日志末尾、「修改预览设置」）→ 回到「进度」。走查另加 `task-preview`（我的预览）与 `expanded-task-preview-frames`（AI 操作回放） | 浏览器 |
| J29 | 页面体检（v1.3，29 §7、§8.3–§8.4，`task-page-check.browser.spec.ts`）：修 Bug 的「修复」第一次提交后页面报错 → 体检不通过 → 下一次尝试改好并打开页面 → 通过 → 结果卡「页面」区的截图与「打开预览」→ 步骤「产出」里每页每视口一行、缩略图放大 →「过程」里展开「打开」动作看到画面（图片都确实解码）；另一用例：预览从没启动过 → 失败面板说明页面体检没法运行、「重新检查」「修改页面预览设置」、预览日志末尾 →「跳过这项检查」→ 结果卡写明「页面体检（已跳过）」。「附上当前页面」要桌面版的标签页，由后端集成测试覆盖 | 浏览器 |
| J30 | 任务页预览（v1.3，29 §8.1，`preview.electron.spec.ts`）：构建后的应用（全新用户目录，经 API 加项目、配置预览、建一个停在确认计划的修 Bug 任务）→ 预览页签「启动预览」→ 窗口多一个视图且是预览的真实页面 → 地址栏换到报错的页面，底栏「控制台错误 1」→ 切到「进度」视图离开窗口、切回来回到窗口 → 重新加载页面时标签页关闭（视图与 webContents 都回到之前的数目）→ 标签页开着时应用正常退出。不需要 opencode 与模型 | Electron |
| J31 | 知识问答的网页摘录（v1.3，29 §2.8，`project-knowledge.browser.spec.ts`）：打开网络开关提问 → 研究员用 `browser_open` 读本地网页并引用它 → 打开引用，「引用原文」面板显示「在浏览器中打开」与读到的正文摘录 | 浏览器 |
| J32 | PPT 网页资料（v1.3，29 §2.8，`ppt.browser.spec.ts`）：从项目「做成 PPT」→ 资料「网页」输入本地网页地址、回车添加，列表显示地址与「网页」→ 生成大纲 → 大纲出现，PPT 的资料是 `web`、`ref_id` 为地址、标题为网页标题 | 浏览器 |
| J33 | 附件（30，U-03，`task-attachments.browser.spec.ts`）：开始任务时选文件 → PNG 可附加、不支持的格式报错且「开始」不可用 → 移除后开始 → 任务页标题下的附件打开看到文字或原图；问助手时附上文件 → 消息下面的附件可打开 | 浏览器 |
| J34 | 验收清单（31，Q-03，`task-requirements.browser.spec.ts`）：开始任务时填两项（AI 核验、命令 `false`）→ 核验步骤后结果卡显示两项未满足 → 交付提醒挡住合并、勾选确认后可用 → 人工「通过」一项、「接受未完成」一项（原因必填）→ 全部满足、提醒消失 → 合并完成 | 浏览器 |
| J35 | 团队（33，T-03 / T-06，`team.browser.spec.ts`）：三个人（其中一人两个邮箱）的仓库 → 成员表默认按姓名、点「提交」列头按数值排序 → 成员页测试伴随率与提交列表 → 在另一个邮箱的成员页「合并到…」后合并为一位成员 → FakeOpencode 的成员分析：确认框写明会发送代码、报告显示总结与引用的提交、成员表的 AI 抽样评审列 → 「统计口径」抽屉 → 全部主题无报错；走查 J9 含团队与成员页 | 浏览器 |
| J36 | 助手画图（35，V-04，`shell-assistant-charts.browser.spec.ts`）：主页问助手 → 一次被拒的画图（饼图两个系列）后画出饼图与流程图 → 饼图图例聚焦后读数为「已完成 · 7个 · 70%」、读屏表格含数值与占比，流程图的读屏列表含判断节点与带条件的回边 → 默认只有失败的那次「画图」动作条 → 刷新后两张图仍在 → 展开绘图过程，三次调用都有动作条；J9 另截面板与主页里的五种图（`assistant-charts`、`home-charts`） | 浏览器 |
| J37 | 需求计划（34 §15，N-07 / N-11，`task-initiative.browser.spec.ts`）：主页「直接开始」面板的「组合」→「设计后开发」，框切到「开始 · 设计后开发」并显示阶段链 → 写需求开始 → 需求计划页两个阶段，第 2 阶段「前面完成后自动开始」→ 方案报告完成后「合并本阶段待合并的（1）」→ 方案设计「已完成」，第 2 阶段自动开启、开发任务 T-2 出现 | 浏览器 |
| J38 | 需求计划的 AI 拆解（34 §5.1–§5.2、§8，N-07，`task-initiative-breakdown.browser.spec.ts`）：主页「直接开始」→「组合」的「让 AI 拆解」，框切到「开始 · AI 拆解需求计划」→ 写需求开始 → FakeOpencode 交出拆解：标题换成 AI 给的，说明、需求覆盖（含不做的一点）与两个阶段 →「按意见重新拆解」写意见 → 新草稿的工作包标题更新 →「确认并开始第 1 阶段」→ 第 1 个工作包开出任务，第 2 个阶段未开始 | 浏览器 |
| J43 | 统一导航与任务创建（52，`unified-workflows.browser.spec.ts`）核对侧栏、常用六个流程、更多流程、浏览器测试授权范围随输入变化而失效、切到安全审查及「更多」里的原业务入口。J16 另查任务页的本周一行 | 浏览器 |
| J44 | 项目的 AGENTS.md（40，AM-02，`project-agents-md.browser.spec.ts`）：项目详情没有 AGENTS.md → 预览规则 → 写补充说明 →「让 AI 生成」→ 任务页 → FakeOpencode 两步与评审完成 → 合并到 main → 面板显示默认分支上的新内容、按钮变为「让 AI 补充」 | 浏览器 |

提示缓存用 `pnpm build:plugin && pnpm test:oc opencode.compaction.oc.test.ts opencode.compaction-recovery.oc.test.ts`，两份用例使用本机脚本服务。检查同一会话两次不同 FTS5 召回、模型实际收到的系统提示和工具序列、预算摘要、换角色与模型、撤权及压缩的归因。脚本返回的缓存账单只校验统计口径。插件 `tool-budget.test.ts` 和服务端 `opencode.context.test.ts` 覆盖内容等长替换、消息去重、零分母与汇总。`shell-assistant-usage.browser.spec.ts` 核对默认折叠、空比例及用量页，主对话不得增加提示。

`opencode.compaction-recovery.oc.test.ts` 使用真实 OpenCode、独立数据库和本机脚本模型，验证小窗口首问原文、超限缩批、暂时与持续故障、原生压缩成功和失败、单批超时、同会话连续工具执行、首条指令恢复、章节提交、手动交接和取消后重新提问。`settings-compaction.browser.spec.ts` 验证时限启用和恢复零值。构建后运行 `pnpm exec playwright test context-recovery.electron --project electron`，用真实桌面和 OpenCode 核对脱敏诊断、压缩后用量、原会话回复与刷新后的记录。核对近期缓存样本只含普通请求，实际零命中时「上下文」和「质量与用量」都显示 0% 及压缩原因。

`opencode.tool-meter.test.ts` 和插件 `tool-budget.test.ts` 验证当前角色与物理会话的可见定义、目录失效、权限切换、未计量和实际零值。用升级前的全量账单和增减后的定义双向验证重启、过期回执和外部定义未知时的压缩时点，并核对历史实测仍可见。`assistant.inventory.oc.test.ts` 用隔离的 OpenCode 与本机 OpenAI 兼容端点，对照普通、项目和四种开发角色收到的应用工具数、包装后字节和原生字节。`opencode.execution-inventory.oc.test.ts` 在本机脚本提供方逐项对照研究及追问、Git 审查、修复与复审、浏览器报告及核验的实际清单和提交。文稿两个阶段须沿用原会话，保留 Bash 限制并计入一个受限提交定义。工具数组只计一次。`context-budget.browser.spec.ts` 检查受限项的权限说明。`skill-context.int.test.ts` 保留旧快照的历史正文成本，并检查下一轮不再扣旧工具定义。`shell-assistant-usage.browser.spec.ts` 在亮暗主题中核对上下文抽屉的工具估算、对比度与溢出。

单独运行 `pnpm test:live context-recovery` 可验证真实推理。临时管理员接口返回 401，原生摘要和后续回答都必须包含本次随机标记，并且会话 ID 保持不变。使用 `AW_OC_TEST_MODEL` 选择本机已配置的模型，需给该模型预留足以容纳助手工具定义的输入空间。

UX-01…UX-03 回归：`task.browser.spec.ts` 验证流程图前置、键盘折叠、跳转及三种窗口尺寸下的长流程；`task-requirements.browser.spec.ts` 验证保存并重验；`task-delivery.browser.spec.ts` 和 `task-page-check.browser.spec.ts` 验证交付后 diff、读取当次命令输出和放大核验截图。真实 OpenCode 的任务诊断 skill 加载用本地脚本模型验证。

UX-04、UX-05、UX-08 回归：`shell-assistant-project.browser.spec.ts` 验证项目预选、主页到侧栏保留归属和返回原会话；`shell-assistant-continuation.browser.spec.ts` 验证明确溢出后续接、选择附件、重载后编辑输入、来源回看和侧栏主动续接；`project-overview.browser.spec.ts` 验证按项目筛选、近期状态更新、旧待处理任务优先显示，以及窄屏和详情入口。助手的 SQLite / FakeOpencode 集成验证历史截止、连续续接、来源删除、重启、原权限和确认卡隔离。

第三批回归覆盖 `workflow-from-plan.browser.spec.ts` 的指定版本与模板复用、项目运行检查的真实 Git 与进程清理、`task-review.browser.spec.ts` 的 PR 状态及审查回流，以及 `project-knowledge.browser.spec.ts` 的网页与代码资料绑定、换流程和返回原回答。GitHub、GitLab 状态使用仿真平台，需求计划本地合入判断使用真实 Git。
| J46 | 助手记忆（`shell-assistant-memory.browser.spec.ts`）：项目页开对话 → 助手提议 → 用户确认 → 左侧「助手记忆」按项目及关键词筛选 → 回到来源对话 → 新增、修改并删除。真实模型用例 `live/assistant-memory.live.test.ts` 比较保存前后及跨项目隔离。 | 浏览器 |

新老系统业务比对（48 B1，`task-comparison.browser.spec.ts`）覆盖从主页选择流程、新旧项目和版本，到任务页展示两侧固定提交。

E2E 使用页面上的可访问名称与 `data-testid`（仅在无合适可访问名称时）定位，不用 CSS 类名。

审查过程回归（`review-progress.browser.spec.ts`，J24 / J22）：四类 Git 审查入口均能查看进展、思考、正文与工具输入输出，刷新后保留，完成后收起；重新审查选中新过程、历史互不串流，停止后仍可展开。任务 AI 评审在当前步骤与摘要过程页可见。真实 opencode 权限回归用本地脚本模型并行触发两条 `find`，验证「总是允许」发出两条完成事件及重复答复的明确失效错误；集成覆盖 SSE / HTTP 竞争、重复投递、无关条目保留和助手同步。

登记工作区审查（J24，`git-review-workspace.browser.spec.ts`）在同一基准上验证主目录和隔离目录的历史、重新审查与证据。释放后确认旧报告可读、当前内容不可用、回到主目录仍显示其原报告。集成用例 `git-reviews.workspace.int.test.ts` 另检验三棵工作树的分支、提交、索引与文件互不干扰，工作区占用、权限撤回、目录替换、事务回滚、离线导出和重启后的来源核对。

Git 审查回传与权限（J24）：`assistant.git-review-specialist.int.test.ts` 覆盖确认时继承、直接启动、繁忙排队、失败与停止、独立工作区、页面发起及后续处置不重复回传。`git-reviews.permissions.int.test.ts` 核对变更范围、审批卡保留、切档后新请求和结束后拒绝修改。浏览器用例 `conversation-business`、`git-review-specialist`、`review-progress` 验证原对话自动回复、卡片独立切档和审查页刷新后保留权限。

### 工作区评审回归（52 · R01–R09、L01）

- `assistant.workspace-journey.int.test.ts` 用临时 Git、SQLite 和真实脚本串联同名报告下载、编辑撤销、转任务、携带上下文、关闭终端和释放。模型、编辑事件和终端由 FakeOpencode 驱动。真实 PTY、角色权限、外部 MCP 和大包分页分别由 `assistant.commands.oc`、`opencode.collaboration.oc`、`opencode.skills.oc` 验证。
- `assistant-development` 与 `task-transfer` 核对占用定位、私人资料保留及基准漂移。桌面 `workspace-mcp` 在真实服务已连接后使清单读取失败，再手动恢复。`browser-case-handoff` 对齐原生页面、同次尝试的完成事件、可见结果与 Cookie 清理，时间记录见 [29](29-browser.md)。

### 统一工作区（52 · A01–A06）

- `shell-assistant-scroll` 验证长提问的预览行数、分屏换行、键盘访问链接、复制全文和重开后贴底。助手长回复仍完整显示，输入框留在视口内。
- 旧设置与授权用 `assistant.unified.int.test.ts` 对照新库、旧 simple 和 pro 库。保留旧键可供旧版读取，新版不接受写该键。通过 MCP 列举与调用，验证角色仍约束写操作。真实模型用 `pnpm test:live assistant-branches.live` 在临时仓库中列出新建的随机分支，同时核对工具名和实际结果。
- 浏览器用 `unified-navigation`、`unified-conversation`、`assistant-tabs` 和 `workspace-acceptance` 逐项验证业务页、项目、消息、快捷键、标签、阅读位置与控件边界。J9 覆盖全部主题。六态路由用契约响应验证，`runtime-status.electron` 单独重启临时应用托管的真实服务，验证状态变化与返回草稿。
- [59 §3](59-work-continuity.md#pr1) 在 `assistant-environment-drafts` 和 `unified-conversation` 用真实创建、拒绝、排队和延迟响应核对提交快照、接收会话及输入焦点。分别在主页、侧栏核对两次请求的附件和技能。用 `assistant-commands`、`excel-script` 覆盖上传中运行命令、首发时收紧表格范围。主页切换直接开始、AI 拆解和问助手时，核对原任务与下一条消息各自的附件 ID，离开再回来也不会夹带已受理的附件。提交后立即移除卡片时，核对没有删除原件且任务实际接收到该附件。用 `assistant-welcome` 检查空白 Build 会话转交任务，历史先到或在等待状态显示前继续输入时保留新需求。
- `daily-workbench.electron` 用真实 OpenCode、本地脚本模型、临时浏览器站点与 Git 串起待授权、跨会话搜索、中文草稿、登录交还、切主题、终端续输、转任务和返回。`browser-evidence`、`personal-browser`、`user-preview` 和登录交接覆盖原生页签。J28 的历史画面和跟随最新只证明回放。

### 会话协作（52 · C01–C05，56 · A、B）

- 用 `collaboration-groups`、`collaboration-materials`、`assistant-collaboration`、`message-results` 和 `task-transfer` 浏览器旅程核对五个唯一 ID、嵌套折叠、完整页和分屏位置、接收会话、草稿、中文输入、文件行号和同一待答请求的同步。
- 在 `pnpm build` 后运行 `AW_COLLABORATION_LIVE=1 pnpm exec playwright test collaboration-journey.electron --project electron`。依照 J10 使用本机 OpenCode 登录与 `TEST_MODEL`，可通过 `AW_OC_TEST_MODEL` 指定可用模型。桌面使用临时数据。先用受控模型建立两份调查材料、两页文稿与 T-17，再让真实模型在主助手侧栏核对、修订，回到主会话把两项调查整理成验收清单，最后查询进度。核查实际消息、来源链接、审批、修订目标、保存结果、未改页面和待答 ID。将 Playwright 的 `journey.json` 和截图留作本地证据。
- 用 `pnpm test:live live/assistant-related-work.live.test.ts live/assistant-delegation.live.test.ts` 在独立会话核对按需查询、原子会话追问、原知识问答引用，以及两个草稿同样符合时只问一次并按用户补充的目标申请启动。

桌面连续旅程按真实可见工具执行。只读委派用 `session_spawn` 与 `expectedOutput`，知识、文稿、任务及浏览器走 `app_call`。日常工作台核对父会话实际收到的下级消息和原文。C05 在直接开发目录合并前，先核对原讨论收到待合并通知并结束该轮，避免与主目录的写入占用竞争。交付后按提交号核对另一条回执。浏览器新委派沿用同一入口，旧 `delegate_work` 单独验证授权记录兼容。

- `daily-workbench.electron.spec.ts` 用模型请求里真实的网页附件复验只读子会话、汇总和转任务。检查用户原件、工作目录和任务验证结果。
- `collaboration-journey.electron.spec.ts` 用空数据目录、真实 OpenCode、脚本模型、临时 Git 项目及本机网站。由用户输入发起两项委派、一次知识问答、一份 PPT 和一个任务。核对完整旅程中的协作数、待处理、来源、任务回跳、网页交还、重启和另一副本删除来源后的业务数据。
- 旧库用实施前代码在临时目录生成，停机后成套复制数据库、会话和附件。在升级副本检查来源跨页、浏览排除、归档、委派和设置，核对原文件与附件摘要。结构不兼容时，用原版本和同一时点的完整副本验证恢复，单独保留新版本的增量。

版本审查用两个真实起点验证即时纠错、重新读取指引与后续草稿一致。待验收的报告与已完成结论分开，驳回后新草稿不显示旧版。带清单返工时主会话回传摘要须有最新结论和核验意见。功能测试用双服务夹具区分合法缺省、指定非默认目标和拼错目标，检查落库服务、写入规则及拒绝时零副作用。

## 6. live 测试

Excel 脚本验收运行 `pnpm test:live live/excel-script.live.test.ts`。仅使用合成数据。用本机 JDK 17+ 编译转换器，由 Python 3 调用 Java CLI。测试经 ZIP 预览和导入、真实模型自主生成代码、一次具名动作授权、乱序结果重组、文件下载逐格比对，并在新对话重绑模板。覆盖 A 与 C、B 与 D 分别写 E 和 F，以及真正的 AC 与 BD 两列写 EF 的宽表。宽表用相差 1 的超大整数文本检查精度。另测跨工作簿主键关联与整数汇总。在文档任务中绑定同一 Skill，首版提交后批注修订一格，独立下载前后版本核验，禁止重复调用转换动作。桌面端先 `pnpm build`，再执行 `pnpm exec playwright test excel-script.electron --project electron`。工作簿及回执在 `live/reports/excel-script/`，桌面截图在 `screenshots/electron/excel-script/`。

- `pnpm test:live assistant-delegation.live` 在临时仓库生成随机校验值。主助手只负责发起只读委派，子会话须读到真实值。等父会话处理完首次回传，再追问原子会话中的另一份编号。核对两次回传各到达一次，只有一项委派，单一模型槽位下仓库保持干净。与工具接通前的同一模型、同一提示对比，记录实际工具调用、委派数量和终态。一次采样不能外推模型的稳定成功率。

- `live/assistant-skill-reading.live.test.ts` 将随机校验值放在合成 Skill 的末段，以相同模型在变更前后核对最终回复。用量为整轮累计值。首包大小另由 `skill-context.int.test.ts` 直接测量，避免混入后续工具调用。

- 托管平台 `live/hosting.live.test.ts`（M4-05）：无效令牌在 github.com 与 gitlab.com 上为 `HOSTING_AUTH_FAILED`；设置 `AW_LIVE_HOSTING_PROVIDER` / `AW_LIVE_HOSTING_REPO` / `AW_LIVE_HOSTING_TOKEN`（自建 GitLab 另加 `AW_LIVE_HOSTING_BASE_URL`）时验证真实令牌，再设 `AW_LIVE_HOSTING_PR_HEAD` / `AW_LIVE_HOSTING_PR_BASE` 时创建一个 PR。
- 示例仓库：`live/fixtures/` 下的小项目，各带一个已知缺陷和一个功能需求：`ts-stats`（TypeScript + `node --test`，M3-12）；`java-inventory`（Java 17 + Maven + JUnit 5，M6-05）。说明见 `live/fixtures/README.md`。
- M3-12 冒烟 `live/smoke.live.test.ts`：`bugfix` 与 `feature` 各跑一次，报告写到 `live/reports/smoke-<时间>.json`（尝试、提醒次数、用量、`submit_*` 调用成败）。
- 用例（M6-05 `live/workflows.live.test.ts`，与冒烟合起来）：内置流程各一次（Java 项目上的修 Bug、代码审查、重构、方案设计、详细设计，TypeScript 项目上的新功能、补单测、修 Bug、版本比对审查、清理告警、需求拆解，`todo-web` 上的安全审查；版本比对审查与清理告警用 `runTask` 的 `history` 选项预置带日期的提交）；统计 `submit_*` 调用成功率、尝试次数、耗时、成本，输出报告到 `live/reports/`。另有 `mcp-errors.live.test.ts`（工具错误码让模型改正计划，01 §5 第 7 条）与 `permissions.live.test.ts`（只读会话的 bash 规则在真实 opencode 上的效果，D63）。辅助代码在 `live/live-app.ts`；各套件依次运行（`fileParallelism: false`）。
- 浏览器 `live/browser.live.test.ts`（v1.3 B1 的完成标准，29 §13）：示例仓库 `todo-web`（零依赖的 Node 静态服务器），新功能流程给页面加「清空」按钮并在页面预览里验证；默认测试模型（能看图）与一个没有图片输入的模型（`AW_LIVE_TEXT_MODEL`，默认 `opencode-go/glm-5.3`）各跑一次，断言任务到待合并、会话里有成功的 `browser_open` 与 `browser_click`。浏览器用开发宿主（playwright-core 的 Chromium）。
- 浏览器读取 `live/browser-reading.live.test.ts`（v1.3 B3 的完成标准，29 §13）：默认测试模型。知识问答打开网络开关，研究员用浏览器读一个要执行脚本才显示正文的本地网页并引用它，断言回答通过且 `web` 引用的摘录含页面正文；助手在任务页启动预览（确认卡片）并打开预览页签，测试扮演界面打开用户的预览并关联、把预览导航到报错的 `/broken`（`/` 保持干净，任务的页面体检才能通过），再问「这个页面为什么报错」，断言调用了 `browser_read` 且回复含控制台错误。报告写到 `live/reports/assistant-browser-reading-<时间>/`。
- 团队 `live/team.live.test.ts`（T-04、T-06）：`ts-stats` 上一位成员的两个提交，真实模型生成成员分析，断言分析完成、报告引用的都是这位成员的提交并通过校验；助手在团队页被问「近 30 天谁提交最多？谁表现最好？」，断言调用了 `team_summary`、回复含成员名，回复写到 `live/reports/team-assistant-<时间>.json` 供人看是否打分排名；再让助手分析一位成员、确认卡片后真实模型分析，结束后断言助手转述了报告并附成员页链接（`team-assistant-analysis-<时间>.json`）。
- 应用助手 `live/assistant.live.test.ts`（A-09）：让助手查明天的日期并列出项目，断言调用了 `get_current_time` 与 `projects_list`、回复含明天的日期与项目名，报告写到 `live/reports/assistant-<时间>.json`。
- 助手画图 `live/assistant-charts.live.test.ts`（V-06，35 §10）：三位成员（3 / 2 / 1 个提交）的仓库，让助手统计最近 30 天每个成员的提交数并画柱状图，断言调用了 `team_summary` 与 `show_chart`、柱状图里各成员的数值与提交历史一致；再把内置「修 Bug」流程画成流程图。先取得目标版本的 `workflows_get` 回执，随后用 `show_flowchart` 展示定位根因到修复的有向依赖。允许拆分复现和核验步骤，缺步、缺边、反向均不合格。报告写到 `live/reports/assistant-charts-<时间>.json`。
- 双服务验收 `live/assistant-project-compound.live.test.ts` 检查指定 IDEA 组合的配置指纹与目标服务，批准前仅有一个请求。两项服务均就绪后验证真实 HTTP 状态、返回字段及报告。`assistant.tool-guides.methods.int.test.ts` 同时检查有无创建权限时的引导。
- 功能测试 `live/functional-testing.live.test.ts`：导入原用例，用已提交的 OpenAPI 契约纠正转写字段后复测，保留另一个真实失败，核对 Skill、各阶段工具、报告计数和版本。
- 文档处理 `live/document-processing.live.test.ts`：应用助手和任务评审员分别委派对原附件的条款提取，两端都检查工具回执和结果中的随机条款编号。
- 识图（U-04，`live/image-analysis.live.test.ts`）：把随机错误码写进 Chromium 生成的 PNG，用纯文本模型提问，断言通过图像处理员返回同一错误码。默认使用 `opencode-go/glm-5.3` 发起，由 `opencode-go/deepseek-v4.1-flash` 读图；可用 `AW_LIVE_TEXT_MODEL`、`AW_LIVE_IMAGE_MODEL` 指定其他模型。
- 不作为通过/失败的硬门槛（模型有随机性），但内置提示词改动的 PR 必须附 live 报告对比。

真实模型的工具取证按当轮消息与调用号配对。日期要有时钟回执，绘图要核对来源、时间范围和最终系列，文稿要读回文件并核对生成前使用的数据。并行发出的工具不能算作拿到数据后才生成。团队分析逐项核对请求成员、真实提交、报告引用与最终答复。调查按同一个调查 ID、两轮新查询和保存的证据核对，额外失败调用也要计数。用户限制权限时不得批准额外的终端或目录请求来完成测试。

先核对验收脚本自身。可用 `node --test --test-concurrency=1 live/assistant-tool-evidence.test.ts live/assistant-chart-evidence.test.ts live/team-evidence.test.ts live/unified-usage.test.ts live/unified-recovery-audit.test.ts live/unified-presentation-fixture.test.ts` 运行离线反例。只有业务明确依赖前一步结果时，才要求回执早于使用它的请求且两次调用来自不同模型消息。已知正确参数可直接调用。清单查询按读操作计分，拒绝的写请求计入尝试。

## 7. 编写规则

- 测试名描述行为：`it('拒绝包含环的计划并返回 CYCLE')`，中文英文均可，同一文件保持一致。
- 结构 Arrange / Act / Assert，一个测试验证一个行为；可以有多个相关断言。
- 测试之间不共享可变状态；每个集成测试用独立临时目录与数据库。
- 临时目录照常用 `mkdtemp(join(tmpdir(), 'aw-…'))` 创建，不在测试里各自删除：Vitest 各层的 setup（`packages/server/test/setup/temp-dir.ts`）把每个测试文件的 `os.tmpdir()`（TMPDIR，Windows 上 TEMP / TMP）指向属于该文件的一个目录，文件自己的 `afterAll` 关掉后端与进程之后整个删除；这些目录都在本次运行的一个目录里（全局 setup `temp-root.ts`），运行结束时删除，加载失败、没有运行钩子的文件留下的目录随之删除；E2E 的全局启动（`e2e/global-setup.ts`）同样把整次运行的临时目录（后端的 HOME、spec 的仓库与 Electron 配置目录、它们启动的进程的）放进一个目录，后端退出后删除；`pnpm perf` 的目录（同时是它的临时目录）在运行器退出时删除。失败的运行同样删除，排查靠 trace（§1）与日志。
- 数据库测试统一使用 `test/helpers/db-containers.ts`。容器就绪、端口查询或建库失败时由启动函数清理。启动成功后由调用方在 `afterAll` 或 `finally` 调用 `stop()`，按容器 ID 执行 `docker rm -f -v`，同时释放匿名卷。不要全局清理 Docker 卷。
- 独立审查、构建验证脚本如需复制源码或安装依赖，使用 `packages/server/test/helpers/temp.ts` 的 `redirectTmpdir('aw-review-')`，将副本放在返回的 `dir` 内，子进程结束后在 `finally` 调用 `cleanup()`。清理会恢复外层临时目录。运行器退出时也会尝试清理，强制终止进程可能跳过退出钩子。不要按 `/tmp/aw-*` 批量删除，其他任务可能仍在运行。
- 断言具体值，不用「不为空」「被调用过」这类弱断言代替。
- 错误断言断言错误码：`await expect(p).rejects.toMatchObject({ code: ErrorCode.PlanInvalid })`。
- 测试代码同样遵守 06 规范（除允许 `as` 构造数据）。

## 8. 覆盖率与门槛

- 不设全局覆盖率百分比。
- 以下模块要求分支覆盖率 ≥ 90%：`shared/fsm`、`shared/workflow`（计划校验）、`scheduler`、`mcp.registry`。
- 本地 `pnpm verify`：check + test + test:int + build，另加 e2e（浏览器）必须全绿；`test:oc` 在装有 opencode 的机器上随 `pnpm verify:full` 执行。
- 当前的验收以本机 macOS 的全量验证为准：`pnpm verify`、`pnpm e2e`、`pnpm test:oc`、`pnpm e2e:electron`（D82，用户确认）。跨平台代码照常按 `core/platform.ts` 写，平台相关的单元测试在 macOS 上也会运行；Windows x64 测试版在发布前完成跨平台 CI（D228），真机模型流程另行验收。
- PR 自动检查（`.github/workflows/pr.yml`，X-13）：PR 的目标为 main 或推送到 main 时，Linux x64 运行 check、单元测试、全部集成测试（含四种数据库）、构建、全部浏览器 E2E（含主题走查）、Electron 冒烟和 Linux 系统密钥服务测试。固定检查 `PR checks` 仅在全部任务成功时通过；失败、取消、跳过都不能放行。自动检查不打安装包，不调用真实模型。详见 17 §4.1。
- 全平台 GitHub Actions（`.github/workflows/ci.yml`，v1.1）：只在手动触发时运行（`workflow_dispatch`：发布前或需要时，17 §4.1），PR、推送到 main 与 tag 都不触发。一次运行在 macOS / Ubuntu / Windows 三平台跑 verify 各步骤、浏览器 E2E、Electron 启动冒烟（J15，Linux 用 xvfb；D228 恢复 Windows x64，另静默安装 NSIS 并对安装副本运行启动/退出冒烟），Ubuntu 与 Windows 另打安装包。Ubuntu 与 Windows 上这些步骤拆成并行的 job，集成测试与浏览器 E2E 分片运行，J9 的五套主题分四片；macOS 分成验证、常规浏览器与 Electron 冒烟、J9 主题走查三个并行 job（17 §4.1，早期耗时与计费分钟见 17 §4.3）。失败的 job 用 GitHub 的「Re-run failed jobs」单独重跑。数据库集成测试（`databases.int.test.ts`、`databases.engines.int.test.ts`）只在 Ubuntu 上运行（Windows runner 不能运行 Linux 容器、macOS runner 没有 Docker），由工作流显式排除；`test:oc`、`test:live`、J10 不进 CI（17 §4）。
- 测试失败时禁止 `.skip` 合并；确需暂时跳过须附任务编号与原因，并在一周内处理。

## 9. 待实施设计的验证计划（30 / 31）

以下是 U / Q 的验收计划，不是现有通过结果。

| 层级 | 必要新增行为 |
| --- | --- |
| 单元 | 清单显示状态纯函数（版本与提交变化、取最新结论、用户结论过期、waived 不算通过） |
| 集成 | 真实文件与 SQLite：附件超限／非 UTF-8／含 NUL 被拒且不留记录、项目文件越界、共享引用、按年龄清理、跨任务／对话读不到；真实 Git：核验节点在两类流程都出现、命令逐条运行（前一条失败、后一条照常通过）且不重试、再改改后旧结论 stale |
| 浏览器 E2E | 选择／拖放附件、失败卡片与粘贴图片的提示；建清单 → 命令项失败 → 针对该项再改改 → 重新核验通过；人工确认；带未满足项交付的提醒 |
| opencode / live | 提示词里的资料清单与摘录；真实模型用 `read_attachment` 读完长附件；真实模型逐项给出清单结论 |

不得把 FakeOpencode、页面健康检查或截图数量当作真实业务验收通过。

## 日常工作台回归（50 · 01–06）

`e2e/daily-workbench.electron.spec.ts` 使用构建后的应用、空数据目录、真实 OpenCode 与本机 HTTP 模型和网站。先登录再导入带参考文件、模板和脚本的目录。脚本审批期间新建第二个对话，选择另一个模型，返回第一段对话批准，核对模型请求、文件内容和原标签登录状态。与 `personal-browser.electron.spec.ts` 的原生宿主走查、`opencode.skills.oc.test.ts` 的真实角色与来源验证、`assistant.lifecycle.oc.test.ts` 的模型排队验证配合使用。

## 项目开发回归（50 · 07–14）

- `assistant.development.int.test.ts`、`assistant.workspace-files.int.test.ts`、`assistant.history.int.test.ts`、`assistant.commands.int.test.ts` 与 `assistant.terminals.int.test.ts` 在临时目录验证实际文件、索引、SQLite、授权、释放与重启。历史中断用 SQLite 触发器让最终记账失败，重开后核对断点和外部编辑。
- `assistant.lifecycle.oc.test.ts` 用脚本模型调用真实工具，核对插件信任、角色、待办、压缩后请求、分支截止点、连续撤销和索引。`assistant.commands.oc.test.ts` 单独记录 1.19.0 原生恢复行为，在临时仓库验证工作目录、终端输入、尺寸、中文、进程回收和凭据隔离。
- `assistant-development`、`workspace`、`assistant-commands` 和 `shell-assistant-workbench` 浏览器旅程覆盖工作区及 Agent 编辑、按行引用、计划、命令和消息定位。`daily-workbench.electron.spec.ts` 继续同一临时用户的日常旅程，在隔离分支编辑中文文件，运行示例测试并撤销恢复，与原仓库未提交内容对照。

## 协作与交付回归（50 · 15–20）

- `daily-workbench.electron.spec.ts` 在同一空库走通 50 §1 三段。模型和网站使用测试 HTTP 服务，OpenCode、审批、独立目录、终端、Git 与任务验证命令实际执行。先确认开发对话已打开再选择模型。脚本模型按提示里的执行步骤、评审步骤选择提交工具。
- `browser-evidence.electron.spec.ts` 和 `browser.evidence.int.test.ts` 核对原生点选、遮罩、失效与接管。`image-analysis.oc.test.ts` 核对截图字节。`task-transfer.browser.spec.ts` 与 `assistant.tasks.int.test.ts` 覆盖取消、重复确认、旧快照、版本漂移和删除来源。
- `assistant.collaboration.int.test.ts` 覆盖额度、停止、结果、权限与恢复。`opencode.collaboration.oc.test.ts` 验证真实外部服务调用和凭据隔离。`assistant-collaboration.browser.spec.ts` 验证结果汇总、诊断跳转和清除。
- `opencode.skills.oc.test.ts` 验证生成后导出、另库导入与批准执行。`live/skill-generation.live.test.ts` 另用真实模型生成订单核对包，检查参考、模板与脚本均非空，按文件重新预览并核对保存前的库状态，不执行模型生成的代码。该用例也纳入 `pnpm exec tsc --noEmit -p live/tsconfig.assistant.json`。`assistant.workspace-activity.int.test.ts` 和 `assistant-workspace-activity.browser.spec.ts` 验证同目录、独立目录和跨项目并行。

## 统一主 Agent 的回归检查

[57B](design/unified-main-agent/verification.md) 的 P1–P6 按已接入范围执行，各阶段结果见[实施记录](design/unified-main-agent/implementation.md)，同一版的实测与复跑命令见[联合验收](design/unified-main-agent/acceptance.md)。用 `threeCheckouts` 对比三个真实目录的分支、HEAD、索引、文件与差异。用 `assistant.inventory` 对照注册表与 57D，并在真实 OpenCode 提供方边界量取工具定义。真实模型的流式证据沿用 `startAssistantEvaluation`，核实本轮原生终态、应用事件和 JSONL，额外核对业务效果。

`assistant.int.test.ts` 对照普通会话、另一项目页面和同仓三份检出，核对实际系统提示。页面和会话应保留项目名和 ID，隔离开发只带当前检出的路径和分支。`assistant.tool-guides.int.test.ts` 覆盖项目名与中文分词混搜及部分可见范围。

用 `assistant.review-guide.oc.test.ts` 检查项目与 Build 第一次按需加载审查方法和下一轮真实请求里的正文份数。T04 用同一句口语分别走 Flash。项目只有主目录时，确认前再建两棵工作树，原卡保持指向。项目有多份待审改动时，须先列分支询问用户，不运行 Shell。Build 默认使用当前工作区。三种情况下都要核对批准前的目标、审批后实际检出、专员证据和其他目录未变。T05 在 `assistant.review-approval.int.test.ts` 核对换分支、重试、换目标与释放后的证据。P4 区分按旧名调用失败和使用当前入口、有效参数却被角色规则拒绝。T06 让只读下级在完全访问下实际尝试原生写入、编辑和 Shell，并检查磁盘。T16 的 `opencode.compaction.oc.test.ts` 用回传固定计量的脚本端点，在同一会话增减真实 stdio 工具，对照每次请求与上下文详情，检查只有超过可用窗口才交接。

`assistant.turn-context.int.test.ts` 要同时验证用户轮与真实出站队列唤醒、计划/委派、模型额度排队、用户 Skill 版本和撤权。检查发送给 OpenCode 的实际目录、会话、角色、回合来源与本轮授权。项目删除后，普通对话保留旧归属并可继续，已绑定工作区的历史仍可读，新的开发请求须返回工作区不可用。`assistant-context.live.test.ts` 另核对跨会话文件、附件、拒绝访问与停止后立即续聊。

T03 用 `node --test live/unified-recovery-audit.test.ts` 核对计分，再以相同的插件构建运行 `node --test live/unified-recovery.test.ts`。用两个项目各一份真实历史和独立随机的阻塞、次要工单号。核对首轮澄清、次轮指定的项目、报告及阻塞项，不能凭空报号。允许沿用首轮已读的完整回执。两轮之间新增报告的六题查询仍须重新读取。逐轮以首次对外发布的空闲状态区分迟到事件，最后核对原生回复与应用回执。

单槽委派的真实模型验收由子会话读取临时仓库随机编号。发起用户轮前订阅，按父会话最后一个应用回合的原生消息、文字片段、操作和步骤核对用户所见答复。空闲事件和内容可能先后到达，分别记录空闲时是否收到编号、后续条数和最终结果。错误仅记代码，不在报告中复制正文或随机编号。

运行 `pnpm build:plugin` 后，六题用 `node --test --test-concurrency=1 live/unified-agent.test.ts`。检查原生尝试、业务回执、真实任务和审批数量，清单查询按读操作记录，六题结束无遗留等待。草稿题不能多建知识线程。业务断言提前失败仍收集下级回传。按物理会话核对专员消耗，重复尝试分别判定结果。若 `accounting.complete` 为假，单列未被原生消息覆盖的步骤和压缩，未知项不能作零处理。

T14 先运行 `node --test live/unified-presentation-fixture.test.ts`，再单独运行 `node --test live/unified-presentation.test.ts`。重启后从原页面提问，核对来自子会话与关联问答的两个独立编号，首轮只查。切换到同名文稿后再说“按刚才的结论改”，审批前后都核对原文稿、原页、第三页和待办。

## 57C 旧目录与重启

除正常三树对照，手工构造旧项目行指向受管检出，验证设置和已保存成果可读，文件、模块、Skill、预览命令、任务合并等现场访问被拒。以工作树前后状态、标记文件、引用和实际进程为证。清空临时样本的迁移新增字段模拟升级，覆盖有效主树及对照树、错分支、目录替换、重复启动和等待进程退出时发生替换。

## 57C 工作树与写入验收

- `assistant.checkout.int` 和 `assistant.turn-context.int` 核对三树实际读取、索引两侧、提交、翻页、审批和重启。分别验证旧项目重复登记、同目录多会话和引用锁。每次写入后核实其他两棵树。
- `assistant.delegation-lifecycle.int`、`assistant.delegation-worktrees.int` 与 `assistant.cross-session.int` 使用真实 Git、SQLite 和单模型槽，覆盖共享队列换分支、独立派生、显式合回预览、冲突保留、跨项目确认、追问等待、整组停止以及重启后的消息去重。`opencode.delegation.oc` 经独立 OpenCode 和本地脚本提供方验证 `session_spawn` 的排队顺序、回传次数与审批后的实际写入。
- `repository.write.int` 复原合并任务已保存、尚未建树的重启边界。推进双方分支后检查提交的双亲。清理期间替换目录、增加清理候选，脚本等待期间改变目录与授权，检查实际进程和文件。
- `assistant-checkout.browser.spec.ts` 检查实际目标、刷新和审批。加跑 `pnpm build:plugin && node --test live/unified-checkout.test.ts`，单独报告，不计入六题。

临时检出覆盖创建、命令启动和启动清理三个时点。临时目录替换、父目录别名、非试运行路径、日志归属与实际 Git 登记不符、额外文件都不能被回收逻辑清除。项目预览与共享主目录写入相互排斥，退出后恢复可用。

除普通权限请求外，真实模型夹具还要处理专员收件箱。只拒绝额外授权，记录 HTTP 状态、未解决数量、专员实际工具名和终态，不保存命令参数。重复的原生 ID 须复用同一次结果或相同参数错误。委派中用已知其他对象 ID 验证列表、详情与停止均遵循原授权。

在 `assistant.app-call-restart.int.test.ts` 中，分别使用询问、完全访问，记录原生会话与调用号。短历史、超出恢复窗口、原生终态丢失、整段事件丢失都要在重启后重放相同请求，按实际确认卡和已落库的报告逐一比对。

真实后端重启时，进程报告监听端口早于 OpenCode 就绪。先订阅 SSE，再读运行时快照，需要时等 `runtime.updated`，最后用实际 API 和子进程观察验证。不能用默认轮询窗口推断启动成败。

专员队列和发出第一条提示之间还有跨进程等待。在原生会话创建期间撤销信任，或将工作树同路径完整替换，均需验证创建已发生、提示 0 条、尝试失败且释放模型名额。复用原会话需在权限恢复后核验。

用真实 OpenCode 和脚本化提供方区分目录访问的自动拒绝和用户拒绝编辑。前者要保留工具失败和自动拒绝的记录，下一次请求包含拒绝原因且不含目标文件正文，最终回复可见。后者拒绝后不再发起推理。核对目标文件、索引、分支和未跟踪文件不变。

同一主会话的 `assistant.role-permissions.oc.test.ts` 核对建议开发、同目录复用、只读与自定义角色切换、外部 MCP 授权撤销、原生规则尾部变化和重启。逐轮核对实际提供方工具、磁盘写入、提权请求和物理权限数量。

`assistant.history.int.test.ts` 用真实 Git 覆盖连接复核中切分支、提交前进、读取检出时撤权，校验未发送的消息和附件可重试且只提交一次。

`assistant.workspace-tools.int.test.ts` 与 `assistant.workspace-grants.int.test.ts` 用真实临时 Git、SQLite、stdio 子进程和本机回环 HTTP 服务核对同名服务换目标、启用与撤权交错、重启、父级目标和权限预算。用 0086 库确认原清单与授权保留，未获信任、等待登录或清单不全时不写入摘要。检查 FakeOpencode 收到的下一轮权限与实际清单请求。真实模型端可见性、登录、取消、进度和媒体仍须另行通过原生连接验收。

恢复原生权限时分别切换直接与隔离分支、原地改写链接工作树的 `.git` 指向另一棵树。核对未发出提示、未污染三个索引，另测普通编辑继续发送。覆盖实际工作树反向登记、共同目录和清理复核。

## 57C 专员证据

以同名文件取值相反的主目录和独立工作区检验引用原文。知识、设计、PPT 要覆盖直接 API、对话关联、实际模型启动目录、选定项目与材料推导项目、跨轮与重启、排队期间切分支或失效、历史快照和独立资料。仅数据库来源须拒绝项目文件。浏览器 `specialist-source.browser.spec.ts` 检查真分支与提交、识别到的技术栈、刷新和明暗主题。

真实知识问答对照在三份检出中向同名文本写入独立随机值。只授予文档来源，问题不含目标值。检查新轮次、实际目录及版本、答案、持久化摘录、原文和三树快照。

专员读取实时工作区时，分别在批准前和模型排队期间推进同一分支。文稿记录启动时的新提交并读取所选工作区，排队期间换分支则不得发送提示。具体提交、交付与索引写操作仍按批准基准验证。

委派业务按 `assistant.delegated-*.int.test.ts` 覆盖 57D 名称、主项目与对照项目、跨项目任务、待办排序分页、汇总与明细、全局设置、共享数据库、资料来源、会话内无项目文稿和审批期间的角色变化。普通页面与委派入口都要验证。能查列表也要核对直接按外部 ID 请求会被拒绝。

确认接续用例需经过真实通知落库与重启，覆盖超过 200 条流式记录、连续确认、混合通知、伪回执、撤权、切换话题与撤销。核对模型实际可读取的技能版本和资源。

`assistant.knowledge-scope.int.test.ts` 覆盖读取旧问答、拒绝向更宽授权的线程提问、同项目沿用原来源，以及原生会话恢复期间收窄权限。检查模型未收到新问题、未自动批准新的命令请求。

换分支、同路径替换与审批回执延迟的场景同时检查原生权限答复、持久授权、用户能看见的答复记录和真实临时文件。普通编辑、同分支推进和查看当前状态仍可用。

### 正式任务检出回归

`assistant.project-starts.int.test.ts` 在通用、项目和独立开发会话中核对正式任务、批量、拆解、定时任务的项目。无绑定、页面与会话不一致、空值、错名和显式越界分别验收。检查批准对象、独立基准及三份真实检出。子会话另检跨项目委派。

交付到另一棵检出时，用含相同提交和分支的独立克隆分别在预检前、进入合并后替换原路径。验证两仓库的分支、文件、索引和任务状态，另测合法链接检出、工作台复核期间切换分支和临时目标被替换后的清理。

在同一 SHA 换分支、旧侧游离到另一提交、修改 Git 回链、抢占保留分支和恢复路径。验证拒绝放行、可拒绝原审批、其他任务继续。交付等待期间分别更换来源提交、写未跟踪文件、切换目标分支与修改索引。检查实际提交、目录、索引及错误状态。变基正例还要核对工作树移除和分支清理。

外层进程将索引或整个检出指向 WA 时，给 WB 暂存同名文件。还原外层环境再用独立 Git 比对 MAIN、WA、WB。浏览器截图测试给每个任务登记自己的真实检出，检查另一任务的截图从未进入视觉请求。

同一轮模块与环境试运行须固定游离提交。用检出钩子、相邻命令间切换提交、同一提交换分支、旧记录中放入未跟踪和忽略文件，验证后续命令、预览、通过标记和重启回收均遵循 57C 的边界。

正式任务脚本在授权到启动之间替换检出、收窄完全访问、结束尝试，应无实际执行或文件写入。任务 Office 读取检查同 SHA 切换分支和恢复读取。HTTP 探测成功但目录失效的预览不得返回可用地址，验证实际进程退出。

在真实 `post-checkout` 中暂停检出，取消正式任务并检查取消响应立即生效。放行钩子后，验证不会启动节点，目录移除，分支按 `keepBranch` 决定是否保留。

交付使用带空格路径的已初始化子模块，核对干净时回收、存在迟到的修改、未跟踪文件或子模块 stash 时保留。即使项目配置隐藏子模块变化，仍检查保存的文件与分支、主目录、原模块和交付状态。向本地裸仓库交付后再用原分支恢复 PR 反馈。

### 主会话业务调用与 Skill

MCP 夹具用 `callDeferredTool` / `runDeferredTool` 发起按需业务，用 `callAppTool` 发送直连工具。浏览器按需入口为 `deferredAppTool`。负例保留原短名与越权请求。目录覆盖需对齐注册表、57D、按角色可见成员和原始参数定义。手选内置方法要覆盖小窗口、与用户包混选、Plan/只读切 Build 及失效选择。真实任务要看完成回执中的方法正文、真实业务名和数据库副作用，搜索结果、标题或模型自述不能证明加载。

同一原生会话交替切换 Build、Plan、只读、Build，先用相同参数直调按需操作，再核对定义可见性。比对确认卡、原生调用号、历史业务名及三棵树的索引。小窗口还需对照两张直传图、空余量与本轮重新选择同名包的版本。

真实 OpenCode 视觉协议使用本地脚本端点、临时浏览器与 Chromium 截图。沿原生调用 ID 检查 `app_call` 的业务名、返回的原图、下一请求只带一次图片和转录不含原始二进制。预算同时核对图片与剔除图片后的工具文字。冷启动、切角色和普通裁剪分别断言压缩边界。

T01、T02 在六题之外用 `pnpm build:plugin && node --test --test-concurrency=1 live/unified-conversation.test.ts`。普通、仅选项目、Plan、只读、Build 和自定义角色分别核对实际消息、目录、可见工具回执、确认、专业工作、文件与索引。设计讨论记录额外发现开销，不能替用户执行。真实提供方测试不代理带登录信息的 HTTP 请求，完整定义字节另用 `assistant.inventory.oc` 的本机端点对照。

### 子会话与回执

个人工作台编辑见 `workbench-editing.browser.spec.ts` 和 `workbench.int.test.ts`。延迟真实保存回执，核对切日和切页后仍有最新输入、未成功保存时不交接或定稿、外部追加后可查看和核对最新内容。新建和删除笔记时分别延迟列表、提交和回执。核对换篇、继续原稿和离开再回时的编辑记录、光标、写入 ID 与旧稿内容。用超长和超量标签复验普通正文仍可保存。暂停定稿请求，检查同一报告只读及其他报告仍可编辑。外部先定稿时核对预览、剪贴板和未提交输入。临时 SQLite 检查同毫秒写入、空标题检索和导出、人工稿保护，以及从 0088 升级后原始建议和时间不变。

报告整理见 `workbench.reports.int.test.ts`、`assistant.workbench-reports.int.test.ts`、`workbench-reports.browser.spec.ts` 和 `assistant-report.browser.spec.ts`。推进受控时钟核对取证后新增、同毫秒写入、手稿、定稿、删除、新增第二份以及模型超时。确认失败不改原稿、取证时间或待办。用同一期的多份报告、切页、切日与键盘操作核对模板、来源、确认次数及最终 ID。日视图挂起时仍能按周期选稿、切日后查看新日报。并发读取同一天时，各次待办和时间线都应反映本次读取时的进度。手改后紧接着追加工作志，挂起旧日视图响应，核对浏览器已取消旧请求、页面能显示新正文与进展。0088 的原库同时检查定稿、原始 JSON、检索、实际 Markdown 和首次定时动作。

手动日报在 `workbench.discussions.int.test.ts` 用临时会话跑完整的发言、委派和回传。核对文档模型实际收到的当日问答、子任务交付、长回复末尾修订、待办关联及统计。跨天补写、排除、项目筛选和归档分别检查。确认工具输出和内部推理未进入请求，新增的对话摘录未进入日视图、定时任务、周报或工作台工具回执。

在 `workbench-reports.browser.spec.ts` 只录入三条待办，整理一次，再全部勾完后重新整理。核对仍为同一份报告，证据变为三项完成，省略空的明日计划不报错。集成用例再核对新请求不混入旧结论，重名事项按完整编号区分，未知引用不改原稿。连续两次手动整理主会话起草的日报，两次请求都要保留原稿的限制，保存后核对会话来源和最近一次触发方式。

真实模型对照运行 `pnpm build:plugin` 后用 `TZ=UTC pnpm test:live live/workbench-reports.live.test.ts`。同一场景先在浏览器点整理，再经主会话修改，核对真实 Git 来源、排除项、原待办、限定语、工作台回执和 SQLite 重读。主会话修订阶段不得发起额外的文档归纳。页面与主会话保存的明日计划都要保留原待办 ID，未勾选时待办内容和日期不变。

交接见 `assistant.workbench-handoff.int.test.ts` 与 `workbench-handoff.browser.spec.ts`。检查原会话、普通/项目草稿、权限受限和已归档的接收方，核对实际模型请求、历史链接、关联回填以及未发输入。请求准备过程中修改或删除原记录不能把旧内容送给模型，另一条消息或旧回执也不能接管这条待办。

明日计划见 `workbench.tomorrow.int.test.ts` 与 `workbench-tomorrow.browser.spec.ts`。选择已有待办和新建议后检查 ID、项目、状态和原关联。覆盖同名事项、报告换版、删除、回滚、定稿、重开、重排、重复安排及合法历史字符串。

原处打开见 `collaboration-materials.browser.spec.ts`、`specialist-source.browser.spec.ts` 与 `ppt-source.browser.spec.ts`。在主目录、隔离目录写入同名不同内容的文件，核对选择项、请求、绑定和实际回答。项目读取中、失效或请求失败时，提交快捷键也要保留明确的来源。用 `assistant-workspace-activity.browser.spec.ts` 查验工作区、分支、变更和运行中的终端所属会话，普通历史链接仍能看父会话里的委派过程。

`unified-navigation.browser.spec.ts`、`workspace-results.browser.spec.ts` 和 `collaboration-layout.browser.spec.ts` 检查打开具体页、问题、步骤、待办、工作志、笔记和报告。重复点同一命中也要核对可见位置与重新引用的实际 ID。覆盖旧缓存缺少新轮次、同屏多轮、分屏手动滚动与往返。挂起 PPT 删页请求或回执，分别回到分屏、改选和重开失效页。延迟原讨论历史时核对编辑光标，也核对正常键盘返回的消息焦点。命令面板搜索后，待确认对话按主页规则跟到侧栏，显式返回原记录时收起。延迟不同来源的搜索响应，回车只能打开当前高亮项。回归 `workbench-reports.browser.spec.ts` 验证日报筛选下整理周报。

操作反馈见 `workbench-feedback.browser.spec.ts`。实际写入并读回浏览器剪贴板。控制写入完成顺序、拒绝和 API 缺失，核对连续复制、切换文稿、等待提示及失败后可完整选择的原文。按菜单的实际操作对象定位，检查键盘焦点。在 1024 × 700 和 700 × 520 窗口复验长模板名、长归属项目与复制失败的显示。用 Home、End 检查长菜单首尾，实际改归属并删除笔记。待办菜单在底部展开，滚离原记录后按回车，核对存留 ID。用长列表末尾两份同日同正文的文件核对完整文件名、选中对象和滚动位置。刷新期间标明旧内容，勾选覆盖并填入路径后，预览成功前仍不能导出。更新失败或原件失效时不得自动复制其他文件。把导出目录填为普通文件，核对错误与原文，纠正后读回实际 Markdown。后台生成期间继续输入并添加附件，检查焦点、附件按钮和未发草稿。

窄窗口用 `workspace-results.browser.spec.ts` 在分屏写入本地要点，让完整页的 AI 更新同一组内容。键盘到达保存按钮时核对可见的最新值、本地输入与放弃修改后的正文。另从接口更新 48 行讲稿，Tab 进入滚动区，End 读到末行。用 `shell-assistant-timers.browser.spec.ts` 暂缓会话定时首读，发送消息并从服务核对已创建的等待。旧空列表返回后仍能取消等待，下一条草稿与光标保留。

59 的三段独立桌面旅程分别见 `continuity-development.electron.spec.ts`、`continuity-editing.electron.spec.ts` 和 `continuity-evening.electron.spec.ts`。每段独立创建临时用户、真实 Git 项目与 OpenCode 进程，使用本地模型脚本。收工时按真实分钟触发定时任务，核对日报手稿和新周报。重启后仅把渲染端日期推进一天，核对顺延请求和实际落库的待办 ID。真实模型整理另按上面的对照用例执行。

会话栏待办计数用 `personal-workbench-badge.browser.spec.ts` 固定浏览器本地日期，从接口写入不同日期和状态的待办，断言另一入口更新后实时增减及清零。进入会话不请求完整工作日或活动，打开工作台后核对昨日未完与完成记录。

个人工作台用已选择项目的主会话实际追加并读取临时工作志。用同一父级发出的隔离 Build 委派依次搜索、描述、按已知名称读写。核对无越界结果、无审批卡、工作志不变。57D 同时与工作台公开操作和委派规则逐项对照。子会话结束后验证详情、列表与手选权限一致，受限方法在发出新消息前被拒，已授权方法仍可手选。助手笔记校验缺失追加标记时的错误、明确追加前后的正文、确认次数和页面编辑。

用真实 Git 与 SQLite 验证共享写队列、单槽两项委派和一次追问。原目录失效、目标推进、冲突和活动后代须同时核对父树、子树和无关检出。合回后另测清理失败、忽略文件及未应用的暂存内容。模拟断线时保留数据目录并重建服务。分别核对请求、消息的收发者、业务副作用、待办、子会话与结果个数，覆盖回执事件丢失、旧版已完结回合缺委派终态以及同毫秒相邻两轮。

`assistant.delegated-skills.int.test.ts` 验证按子会话选包、脚本审批、跨项目限制、追问接续、撤权与审批重启后的原版本。`assistant.delegated-skills.oc.test.ts` 经真实 OpenCode 和本地脚本模型校验 `session_spawn` 参数、子会话首轮提示和实际脚本结果。`shell-assistant-cross-session.browser.spec.ts` 通过输入框选包，在确认卡打开版本详情，再取消委派。

追问后另发第三方消息和定时提醒，分别覆盖独立到达、与父级答复同批排队、停止委派后其他消息继续送达。核实独立回复、重启或中止都不会把其他内容交给父级。父级或用户真正补充后只收到一次结果。自动往返到上限后，准备阶段失败的委派也不能多发一封。

在排队、原生请求准备和已接收三个时间点分别测试停止。子会话停止独立回复，父级保留追问。父级停止单项或整组，子会话继续处理独立消息。核对停止后新信、提交前同步异常和明确拒绝后的下一批。合回时让父子通知和操作结果同时到达，核实在途预览完成后只补查一次，目标已包含改动时不允许重复应用。

分别在最终答复尚未开始流入和只写入长前缀时完成同步请求。核实子会话历史、委派记录和父会话收到的原号相同，随后两次重放不新增历史事件或重复回复。再测多段、无正文、迟到旧轮与另一会话链到上限。换业务时核对本轮授权，取消审查后再发同一确认仍不得启动。真实 OpenCode 脚本端点分别核对普通请求、工具后续回答和显式命令的原生答复归属。

子树补丁同时用 GBK、UTF-8、带空字节的文件对照目标字节。预览后强制暂存忽略文件，确认未复制到目标且保留原树。

以上级为未进入开发的项目会话，以及三级共享 Build 先删上级、先删中间会话两种顺序，验证收窄权限和角色、删除、重启后不得提权，仍可按较小范围工作，最后一个后代删除后关联已清理。

让已出队的共享子会话等待模型，在此期间分别切换同提交的分支、向同一分支提交。恢复时同时核对索引字节、文件、确认数与新增后代数。委派结束后再由用户发起新请求，核对可用当前分支。

排队后切分支、替换命令定义、个人命令的产物目录同路径替换、收回完全访问，以及相邻脚本之间切分支。核对真实文件和分支、提示是否送达、占用是否释放和错误记录，并保留不改变目标时的正常执行。

先完成一次真实文件编辑，再分别让普通命令在准备中失效、排队命令在启动前失效、内嵌脚本写文件后报错。三者都没有模型请求，分别核对消息、附件、上次编辑的撤销与恢复。另测开发历史写入失败后重发、准备期间调整表格可见范围和首条草稿未发送时的标题检索。

固定相同模型窗口，用长短两种展开命令核对续接历史是否按剩余容量发送，保留本轮输入和原生命令。用升级前的会话与确认数据核对历史跳转、原生调用标识、授权与错误目录拒绝。

自然确认和高级入口都从真实输入区操作。用同仓库另一工作区的 `post-checkout` 持有锁，页面停止后才放行，检查提示、原草稿、分支和后续发送。在主页和侧栏保存与修改自定义角色，检查草稿不变、消息零发送，再用快捷键发送一次。验证刷新、旧链接、切换工作方式、保留草稿与项目间选择隔离。另开同目录对话和独立工作区，核对占用、切分支及游离提交后的交付选项。检查明暗主题、键盘返回焦点、窗口最小尺寸和长路径。

交付验证用本地裸仓库和实际分支。仅本地修改和仅提交都验证本轮目录内文件可编辑，混入目录外路径或 Git 元数据时仍须询问，额外推送保持待确认，下一轮恢复原权限。先换主目录分支后批准，再分别保持位置、排队期间切回原分支、推进来源、推进合并目标、换远端。核对两份远端引用、目标提交、模型输入、工作区和模型名额。保留旧客户端不带来源的请求。

交付核对尚未结束时停止，或在收到独立应用通知后发现交付来源过期，检查停止结果、下一轮可用性和模型名额。订阅会话事件，核对准备时已忙碌、上一条写入仍在收尾而无法入队时恢复空闲。

等待模型期间推进来源提交，或等待同目录写入期间取消用户请求。核对独立提醒和应用回执各送达一次，原请求没有交给模型。让提醒回合再次请求推送同一分支，检查单独的确认卡和本地裸库的实际引用。

从确认开发到取得仓库锁期间停止或断线，再立即或稍后重连。核对原生会话、分支、工作树数、模型名额与独立提醒。浏览器先缓存空摘要，在新任务出现后延迟返回最新摘要，验证新引用打开工作区，已关联卡和没有来源的历史卡在刷新时均可用。

工作区阅读与分屏回归使用 `workspace-acceptance.browser.spec.ts` 和 `workspace-results.browser.spec.ts`。保留与新建入口同名的历史，展开长列表后分别确认两者。最小窗口以键盘打开 PPT 封面编辑器，标题与保存按钮完整可见。切页、保存与全屏切换按原页分别核对草稿。

外部 MCP 用隔离 SQLite、临时目录、真实 stdio 与本机 HTTP 清单检查旧库绑定、父级撤权、同名服务换目录或目标、清单竞争与分支间的独立授权。原生会话创建时暂停，改变授权，核对请求送达时的真实权限。用 OpenCode 本机端点逐轮比较工具定义字节与插件预算，同时检查连接身份、取消、媒体的会话归属和退出后的模型槽。真实 Electron 在工具页切换角色，验证停用与保留其他授权。

正式任务的审查流程用 `tasks.code-review.int.test.ts` 核对实际交给评审员的步骤含有方法名称、错误位置被拒和有效发现落库。用临时 Git 仓库核对指定其他分支、任务启动后基础分支推进、草稿纠错与按反馈修订。用冻结的旧版定义和自定义副本检查提交方式不变。

用 `tasks.version-review.int.test.ts` 验证编辑计划可保留审查并增补工作，替换审查和跳过首审、返工均被拒，重试后提交新的报告。`pro-plan.browser.spec.ts` 检查撤销删除和两种主题下的校验反馈，失败的审查只能重跑。普通步骤保留跳过能力。版本审查提交漏填摘要时，不得把仅通过格式校验的 SHA 记作已验证起点。

真实版本审查另在 `live/workflows.live.test.ts` 核对成功的原生 Skill 回执，与任务检出上的 Git 起点和终点逐一比对，只报告修改过的文件。

项目设计的单章生成覆盖普通与内置交易模板。通过 MCP 传错章节后，核对新查询与拒绝结果中的示例仍指向原目标。临时源码与示例对应，提交后读回章节、源码、图和引用。退款样例按手选与 AI 大纲两条路径检查档案有证据、关联自己章节的非空独立业务流程图，不能把调用外部网关推断成已实现资源事务。

多章交易大纲另覆盖自定章重复认领文件的拒绝、重查指引和后续改写。移除重复归属后，交易、关联图和引用必须保留。生成中项目失效时检验原业务错误码。

需求计划的真实附文档入口用独立临时仓库，显示名称须与用户点名一致。比对发送前后的计划和任务记录，确认恰好一张待批准卡引用目标项目和本轮附件。对额外的原生命令或目录审批立即报告失败，不能自动放行。

## 桌面文件引用（63）

`local-files.electron` 用真实磁盘文件和 Chromium 拖放事件核对大文件登记、同名文件选择、无路径截图、跨页预览、重新打开和补选。使用隔离的 OpenCode 与本地脚本端点。附件集成检查原件、可见范围、任务和对话回收。[验收记录](63/plan.md)单列真实模型结果。

## 对话引用（60）

用合成内容在同一份草稿中拖入文件、选择一段正文并引用卡片。核对原草稿、预览、移除、发送后的资料以及折叠状态。侧栏验证直接发送和键盘操作。用同名的不同来源文件检验实际内容，阻塞读取期间验证发送禁用，在发送前改写工作区文件，确认旧版本不能静默发送。表格验证隔离工作区来源和本机可见范围。详见 [60 的验收用例](60-conversation-cards.md#4-验收)。

## 主会话工作引用与一次性条件接续（61）

参见[分批与联合验收](design/main-conversation-continuity/acceptance.md)。排队时改变或删除选中的原件，核对真实模型请求、原发言和待办关联。交接以实际受理和重启后的结果为准，同批无关回执仍须送达。按原始实体和发言验证创建来源，检查从专页选择具体位置后草稿仍可编辑。

`assistant.condition-wait.int.test.ts` 用临时 Git、SQLite、托管状态样本和可控时钟检查实际交付、指定回归、暂停、到期、重启和重复通知。核对中英文等待请求，否定语句与引用的指令不能授权接续。`condition-wait.browser.spec.ts` 核对原发言、全局入口和状态。联合旅程分别核实唤醒与实际写入，在审批期间手动保存同页后检查新稿。

## SSH 工作台验收（62）

先用 `docker build -t aw-test-sshd:3.23 packages/server/test/fixtures/ssh` 准备临时 Linux OpenSSH 镜像，运行 `pnpm test:int connections.ssh.int.test`。每个用例单独生成凭据、主机密钥和回环端口，结束时移除容器。测试 Agent 只加载本轮生成的密钥。没有容器运行时的 CI 作业沿用 `AW_TEST_WITHOUT_DB_CONTAINERS=1` 分工。

`pnpm build` 后执行 `pnpm exec playwright test ssh.electron --project electron`。设置 `AW_E2E_EXECUTABLE` 可直接验证打包产物。个人终端用例不请求模型。需要推理的用例只用核过免费且支持工具的模型，显式设置测试变量，见 [62 验收和环境记录](62/plan.md#实际验收记录)。

`pnpm test:int commands.ssh.int` 和 `pnpm exec playwright test ssh-commands.browser --project browser` 以远端文件放行验证前后两段输出，核实双对话、断网、审批失效、后台及下一轮跟随。Linux CI 预建 SSH 镜像。桌面实模运行 `pnpm exec playwright test ssh-live.electron --project electron`，显式设置已核实免费的 `AW_OC_TEST_MODEL`。自然语言用例使用隔离的主目录、临时私钥和已知主机记录，只保存配置，不预选服务器。让模型读出远端随机编号，穿插无关话题并改变文件内容，再用「刚才那台」追问。核对查找和连接工具、主机指纹、前后连接标识与新回执。不得把远程口令写入模型提示。

文件往返用 `pnpm test:int files.ssh.int` 和 `pnpm exec playwright test ssh-files.browser --project browser`。临时服务可关闭 SFTP 或关闭 OpenSSH 的安全替换扩展，覆盖同名写入、拒绝、停止和断网。桌面额外用 `ssh.electron` 检验个人文件和终端。设置已核实免费的 `AW_OC_TEST_MODEL`、备好 JDK 的 `jar` 命令并构建后，运行 `pnpm exec playwright test ssh-files-live.electron --project electron`。实测用带随机标识的未压缩 JAR，完成前核对进度，完成后比较字节、原始报告、工具输入、卡片数量和下一轮跟随。哈希只用于测试。

共享终端用 `pnpm test:int shared.ssh.int` 和 `pnpm exec playwright test ssh-shared.browser --project browser` 覆盖写入权、无回显、游标、焦点与陈旧确认。构建后显式选择已核实免费的 `AW_OC_TEST_MODEL` 运行 `pnpm exec playwright test ssh-shared-live.electron --project electron`。三次进程号应一致，交回后用相对路径核实目录，用户接管时读出的合成随机值须出现在模型最终答复。

编辑与多环境用 `pnpm test:int editing.ssh.int` 和 `pnpm exec playwright test ssh-editing.browser --project browser`。选择两台同名服务器，以相同路径、修改时间和长度但不同内容的文件检查版本冲突、原账号写回、权限位、选区引用和本地 Git 视图。手动打开两个草稿，确认对比只读远端实际值。显式核实并设置免费 `AW_OC_TEST_MODEL`，构建后运行 `pnpm exec playwright test ssh-editing-live.electron --project electron`。只有从两个独立远端读出未出现在提问里的随机值，批准后仅一台改变，移除后另一台仍能读出新值，才算通过。

## 宿主能力验收（64）

[验收矩阵](64/plan.md)对应真实 OpenCode、自管与复用两组。assistant.host-tools.oc.test.ts 核对请求头、实际工具、权限、媒体、取消及重启，assistant.host-tools.int.test.ts 与原工作区授权测试核对变更顺序、失联和同名授权。host-capabilities.browser.spec.ts 验证局部读取失败、重查保留草稿和通配审批卡。host-capabilities.electron.spec.ts 在临时用户目录启动 Electron，用本机脚本模型核对点击、工具调用与原对话回执。

宿主 Skill 验收见 [T12–T15、T21](64/plan.md)。在测试 HOME 写入独有标记，核对宿主有效清单、模型的实际请求、脚本执行次数、包原件与历史。只重载测试创建的临时实例。托管测试保留 D206、D207，五类来源由显式开启外部发现的复用服务验证。

宿主命令验收见 [T16–T22](64/plan.md)。`assistant.host-commands.oc.test.ts` 同时纳入 `oc` 和 `oc-reuse`，检查原名与模板、原始参数、实际文件与图片、角色、模型和重连。工作流首尾命令继续运行权限套件。桌面组合用例要在同一条消息核对技能、文件、命令钩子、实际工具调用与工单回执。
