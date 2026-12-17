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
| 集成 | Vitest | 模块 service 与 HTTP/MCP 接口：从 API 或 MCP 调用到数据库与 Git 结果 | 真实 SQLite（临时文件）、真实 git（临时仓库）、Docker 中的真实 MySQL（项目数据库，需本机 Docker；PostgreSQL、openGauss、SQL Server 可选，24 §7）、FakeOpencode、假 Hosting 服务 | `*.int.test.ts` | `pnpm test:int` |
| opencode 集成 | Vitest，标记 `@opencode` | runtime 托管、配置注入、插件、事件解析 | 本机真实 opencode 1.19.0，**不调用模型**（只启动、读配置、建会话、发 `noReply` 消息）；唯一例外是 bridge 插件测试（只有模型能让 opencode 调用工具），用免费模型 `TEST_MODEL`（默认 `opencode-go/deepseek-v4.1-flash`，D62）。需要 opencode 运行工具但不必调用模型的测试（如 `opencode.permissions.oc.test.ts` 检查 bash 规则在真实 opencode 上的判定），用测试内的本地 OpenAI 兼容服务按脚本返回工具调用（opencode 内置 `@ai-sdk/openai-compatible`，经 `OPENCODE_CONFIG` 指向的临时配置注册）。测试文件串行运行（`fileParallelism: false`）：每个文件托管自己的 opencode，共用用户的 opencode 数据库，同时启动时会因「database is locked」退出 | `*.oc.test.ts` | `pnpm test:oc`（先构建插件） |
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

## 4. 假实现与测试工具

| 名称 | 位置 | 说明 |
| --- | --- | --- |
| `FakeOpencode` | `packages/server/test/fakes/fake-opencode.ts` | 实现 `OpencodeClient` 接口；`fake.enqueue(script()…, match?)` 为之后发给会话的消息排一个回合（`match` 按会话标题、agent、目录的子串选会话，第一个匹配的脚本生效）：`edit(file, content)`、`text(…)`、`think(…)`（流式的思考片段）、`callTool(name, args)`、`callAppTool(name, args)`（助手 MCP）、`ask(...)`、`requestPermission(...)`、`hang()`（一直工作直到被中止）、`usage(input, output)`（本回合结束时报告的 tokens，默认 100 / 20）、`error(name, message, { idle? })`（`idle: false` 时报错后不再发空闲事件），回合结束即空闲（没有排脚本的消息直接空闲）；真实写 worktree 文件、真实通过 MCP 调用后端（注入 `__aw_session`）。可断言 `sessions`、`prompts`、`toolCalls`、`aborts`、`permissionReplies`；`crash()` 模拟运行时消失；`failNextPrompt()` 让下一次发消息失败（`OPENCODE_REQUEST_FAILED`）；`settled()` 等待已开始的回合放完。浏览器 E2E 中后端以 `AW_FAKE_OPENCODE=1`（仅开发模式）使用它，spec 经开发接口 `POST /api/v1/dev/fake-opencode/scripts` 排回合（按项目的 worktree 目录匹配，互不干扰）；`createTestApp({ dataDir, fake })` 复用同一个 FakeOpencode 模拟后端重启 |
| `FakeHosting` | `test/fakes/fake-hosting.ts` | 本地 HTTP 服务模拟 GitHub/GitLab 用到的少数端点（`tls` 选项改为 HTTPS，`host` 指定地址里的主机名，D164）（读仓库、建 PR/MR、按分支查找打开的 PR/MR、GitHub GraphQL 审查讨论、GitLab 讨论），只认一个令牌；`createTestApp({ hosting: fake.endpoints })` 指向它；断言 `pullRequests`；`failNextPullRequest(status)` 模拟平台报错；`addReviewThread(head, …)` / `addComment(head, …)` 扮演审查者、`closePullRequest(head)` 模拟 PR 已合并或关闭（21）。浏览器 E2E 中后端以 `AW_FAKE_HOSTING_TOKEN` / `AW_FAKE_HOSTING_REPO`（仅开发模式）使用它，spec 经开发接口 `POST /api/v1/dev/fake-hosting/review-threads`、`/comments` 添加意见 |
| `startMysql()` 等 | `test/helpers/db-containers.ts` | 用 Docker 启动一个数据库（随机本地端口、空库 `shop`），等它可以连接（日志中的就绪行；openGauss 的日志写文件，改为等 Docker 健康检查通过的事件）后返回连接参数、`exec(sql)`（管理员身份）与 `stop()`：`startMysql`（MySQL 8.4；可传 `createTestCertificates` 的结果，换用测试 CA 签发的服务器证书）、`startPostgres`（17.6，开 TLS，用镜像的 snakeoil 自签名证书）、`startOpenGauss`（7.0.0-RC3，只用 sha256 认证）、`startSqlServer`（2022，自生成证书）；数据库集成测试在 `beforeAll` 中启动一次。镜像需先 `docker pull`（`DB_IMAGE`）：MySQL 必需，其余没有拉取时 `imageAvailable` 打印 `docker pull` 命令、相应用例跳过 |
| `createTestCertificates(hosts, { extendedKeyUsage? })` | `test/helpers/tls.ts` | 用 openssl 命令行生成一个测试 CA 与它为 `hosts` 签发的服务器证书（企业 CA 的替身，D164；`extendedKeyUsage: 'clientAuth'` 造出不能用于服务器的证书），返回目录与 PEM |
| `createGitHttpServer({ root, tls, host? })` | `test/helpers/git-http.ts` | 以 `git http-backend` 提供 `root` 下裸仓库的 HTTPS 智能协议（允许推送），证书由测试 CA 签发；git 推拉用应用的 CA 与代理的集成测试用它（D175） |
| `createTestProxy()` | `test/helpers/proxy.ts` | 只做 HTTPS 隧道（CONNECT）的 HTTP 代理，记录每次的目标；任何主机名都连到本机，测试用只有经代理才能解析的主机名验证请求确实走了代理（D165） |
| `makeZip(parts)` / `minimalXlsx(sheetData)` | `test/helpers/zip.ts` | 手工拼出的 zip 与最小的 Excel 工作簿：解压后大小作假的 zip 炸弹、不是 Office 的 zip、超过单元格上限的工作表（39 §14）；真实软件保存的样本在 `test/fixtures/office/`（见其中的 README） |
| `createTestRepo()` | `test/helpers/git.ts` | 在临时目录建 Git 仓库，带初始提交，可选远端（本地 bare 仓库） |
| `createChromiumHost()` | `src/modules/browser/host.chromium.ts` | 浏览器集成测试的宿主：真实 Chromium（playwright-core），`createTestApp({ browserHost })` 注入；页面快照的单元测试输入是从 Chromium 录下的无障碍树 `test/fixtures/browser/orders.ax.json`（对应 `orders.html`），不手编 |
| `e2e/fixtures/browser-host/main.cjs` | — | Electron 中运行真实的 main `browser.ts`（Electron 自带的 Node 直接加载 TypeScript）加本地 HTTP / WebSocket 服务，代替后端发 `browser.request`；`browser-host.electron.spec.ts` 经 `app.evaluate` 驱动，不需要构建应用（29 §14，B-04） |
| `e2e/fixtures/user-preview/main.cjs` | 仅 opencode | 独立临时数据的真实后端、原生 `WebContentsView`、构建后的 preload 和 renderer；`user-preview.electron.spec.ts` 验证用户预览、原生快捷键、助手浮层隐藏/恢复、真实文字读取、离开页签解绑。先 `pnpm build`；不使用用户工作区或现有数据库 |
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
| J10 | 打包应用：引导页 → 添加项目 → J1 精简版（修 Bug，示例仓库 `ts-stats`）；运行中退出重开 → 任务继续完成，被打断的尝试为 `interrupted` 且步骤重跑。真实 opencode 与免费模型 `TEST_MODEL`（生产包里没有 FakeOpencode），每次用全新的用户数据目录；`AW_E2E_EXECUTABLE` 指向打包后的可执行文件（如 dmg 挂载副本） | Electron |
| J11 | 对助手说开始任务 → 确认卡片 → 任务运行（v1.1，`shell-assistant.browser.spec.ts`；同文件另有主页建议 → 对话显示在主页、`open_page` 带用户离开时面板接着显示对话（D112）、「总是允许」→ 设置页撤销、确认卡片参数为名称与中文标签、面板浮层不改变页面宽度、reduced-motion 下开合的冒烟；J9 另截助手的对话、工作中、欢迎与操作详情展开状态，D84；助手画图见 J36） | 浏览器 |
| J12 | 知识问答：提问 → 研究过程（检索、读取）→ 带引用的回答 → 点击引用看原文（高亮、下一处、Esc）→ 续问 → 对话记录中回到对话（v1.1，`project-knowledge.browser.spec.ts`；FakeOpencode 的 `tool` 步骤报告只读的原生工具调用） | 浏览器 |
| J13 | 对助手提问（知识问答）→「正在查资料」→ 导航卡片与带引用的回答 → 点引用看到原文 → 卡片「打开」进入知识对话页（v1.1，`project-knowledge.browser.spec.ts`） | 浏览器 |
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

UX-01…UX-03 回归：`task.browser.spec.ts` 验证流程图前置、键盘折叠、跳转及三种窗口尺寸下的长流程；`task-requirements.browser.spec.ts` 验证保存并重验；`task-delivery.browser.spec.ts` 和 `task-page-check.browser.spec.ts` 验证交付后 diff、读取当次命令输出和放大核验截图。真实 OpenCode 的任务诊断 skill 加载用本地脚本模型验证。

UX-04、UX-05、UX-08 回归：`shell-assistant-project.browser.spec.ts` 验证项目预选、主页到侧栏保留归属和返回原会话；`shell-assistant-continuation.browser.spec.ts` 验证明确溢出后续接、选择附件、重载后编辑输入、来源回看和侧栏主动续接；`project-overview.browser.spec.ts` 验证按项目筛选、近期状态更新、旧待处理任务优先显示，以及窄屏和详情入口。助手的 SQLite / FakeOpencode 集成验证历史截止、连续续接、来源删除、重启、原权限和确认卡隔离。

第三批回归覆盖 `workflow-from-plan.browser.spec.ts` 的指定版本与模板复用、项目运行检查的真实 Git 与进程清理、`task-review.browser.spec.ts` 的 PR 状态及审查回流，以及 `project-knowledge.browser.spec.ts` 的网页与代码资料绑定、换流程和返回原回答。GitHub、GitLab 状态使用仿真平台，需求计划本地合入判断使用真实 Git。
| J46 | 助手记忆（`shell-assistant-memory.browser.spec.ts`）：项目页开对话 → 助手提议 → 用户确认 → 左侧「助手记忆」按项目及关键词筛选 → 回到来源对话 → 新增、修改并删除。真实模型用例 `live/assistant-memory.live.test.ts` 比较保存前后及跨项目隔离。 | 浏览器 |

新老系统业务比对（48 B1，`task-comparison.browser.spec.ts`）覆盖从主页选择流程、新旧项目和版本，到任务页展示两侧固定提交。

E2E 使用页面上的可访问名称与 `data-testid`（仅在无合适可访问名称时）定位，不用 CSS 类名。

审查过程回归（`review-progress.browser.spec.ts`，J24 / J22）：四类 Git 审查入口均能查看进展、思考、正文与工具输入输出，刷新后保留，完成后收起；重新审查选中新过程、历史互不串流，停止后仍可展开。任务 AI 评审在当前步骤与摘要过程页可见。真实 opencode 权限回归用本地脚本模型并行触发两条 `find`，验证「总是允许」发出两条完成事件及重复答复的明确失效错误；集成覆盖 SSE / HTTP 竞争、重复投递、无关条目保留和助手同步。

### 工作区评审回归（52 · R01–R09、L01）

- `assistant.workspace-journey.int.test.ts` 用临时 Git、SQLite 和真实脚本串联同名报告下载、编辑撤销、转任务、携带上下文、关闭终端和释放。模型、编辑事件和终端由 FakeOpencode 驱动。真实 PTY、角色权限、外部 MCP 和大包分页分别由 `assistant.commands.oc`、`opencode.collaboration.oc`、`opencode.skills.oc` 验证。
- `assistant-development` 与 `task-transfer` 核对占用定位、私人资料保留及基准漂移。桌面 `workspace-mcp` 在真实服务已连接后使清单读取失败，再手动恢复。`browser-case-handoff` 对齐原生页面、同次尝试的完成事件、可见结果与 Cookie 清理，时间记录见 [29](29-browser.md)。

### 统一工作区（52 · A01–A06）

- 旧设置与授权用 `assistant.unified.int.test.ts` 对照新库、旧 simple 和 pro 库。保留旧键可供旧版读取，新版不接受写该键。通过 MCP 列举与调用，验证角色仍约束写操作。真实模型用 `pnpm test:live assistant-branches.live` 在临时仓库中列出新建的随机分支，同时核对工具名和实际结果。
- 浏览器用 `unified-navigation`、`unified-conversation`、`assistant-tabs` 和 `workspace-acceptance` 逐项验证业务页、项目、消息、快捷键、标签、阅读位置与控件边界。J9 覆盖全部主题。六态路由用契约响应验证，`runtime-status.electron` 单独重启临时应用托管的真实服务，验证状态变化与返回草稿。
- `collaboration-journey.electron` 的 C05 使用声明上下文上限的本地模型。脚本根据已压缩的成功回执与当前仍可见的调用推进，不能从端点私有计数恢复步骤。检查同一轮恰好两个委派、一项知识问答、一份 PPT 和一个任务，重启后仍可核对。另用 `opencode.discovery.oc` 反复提交参数顺序不同的同一问题，核对模型实际收到的已授权入口、一次成功、一次防重提示与唯一协作记录。
- `opencode.evidence.oc` 把用户原话中的附件标题和文件里伪造的更正同时送入真实 OpenCode。手动压缩后，原有禁止事项仍在，按当前会话内的编号读到原件随机值，下一次工具续发不带该值。核对其他对话没有该编号且原件未变。
- `daily-workbench.electron` 用真实 OpenCode、本地脚本模型、临时浏览器站点与 Git 串起待授权、跨会话搜索、中文草稿、登录交还、切主题、终端续输、转任务和返回。`browser-evidence`、`personal-browser`、`user-preview` 和登录交接覆盖原生页签。J28 的历史画面和跟随最新只证明回放。

### 会话协作（52 · C01–C05）

- `daily-workbench.electron.spec.ts` 用模型请求里真实的网页附件复验只读子会话、汇总和转任务。检查用户原件、工作目录和任务验证结果。
- `collaboration-journey.electron.spec.ts` 用空数据目录、真实 OpenCode、脚本模型、临时 Git 项目及本机网站。由用户输入发起两项委派、一次知识问答、一份 PPT 和一个任务。核对完整旅程中的协作数、待处理、来源、任务回跳、网页交还、重启和另一副本删除来源后的业务数据。
- 旧库用实施前代码在临时目录生成，停机后成套复制数据库、会话和附件。在升级副本检查来源跨页、浏览排除、归档、委派和设置，核对原文件与附件摘要。结构不兼容时，用原版本和同一时点的完整副本验证恢复，单独保留新版本的增量。

## 6. live 测试

- `pnpm test:live assistant-delegation.live` 在临时仓库生成随机校验值。主助手只负责发起只读委派，子会话须读到真实值，单一模型槽位下仓库保持干净。与工具接通前的同一模型、同一提示对比，记录实际工具调用、委派数量和终态。一次采样不能外推模型的稳定成功率。

- `live/assistant-skill-reading.live.test.ts` 将随机校验值放在合成 Skill 的末段，以相同模型在变更前后核对最终回复。用量为整轮累计值。首包大小另由 `skill-context.int.test.ts` 直接测量，避免混入后续工具调用。

- 托管平台 `live/hosting.live.test.ts`（M4-05）：无效令牌在 github.com 与 gitlab.com 上为 `HOSTING_AUTH_FAILED`；设置 `AW_LIVE_HOSTING_PROVIDER` / `AW_LIVE_HOSTING_REPO` / `AW_LIVE_HOSTING_TOKEN`（自建 GitLab 另加 `AW_LIVE_HOSTING_BASE_URL`）时验证真实令牌，再设 `AW_LIVE_HOSTING_PR_HEAD` / `AW_LIVE_HOSTING_PR_BASE` 时创建一个 PR。
- 示例仓库：`live/fixtures/` 下的小项目，各带一个已知缺陷和一个功能需求：`ts-stats`（TypeScript + `node --test`，M3-12）；`java-inventory`（Java 17 + Maven + JUnit 5，M6-05）。说明见 `live/fixtures/README.md`。
- `pnpm test:int modules/mcp/mcp.int` 核对 `submit_plan` 定义、空页面数组的字段错误、未知角色的计划错误以及纠正后仅一份草稿。`pnpm test:live mcp-errors.live` 保持同一未知角色输入，核实 `PLAN_INVALID` 后再次提交成功。参数错误不能代替计划错误。
- M3-12 冒烟 `live/smoke.live.test.ts`：`bugfix` 与 `feature` 各跑一次，报告写到 `live/reports/smoke-<时间>.json`（尝试、提醒次数、用量、`submit_*` 调用成败）。
- 用例（M6-05 `live/workflows.live.test.ts`，与冒烟合起来）：内置流程各一次（Java 项目上的修 Bug、代码审查、重构、方案设计、详细设计，TypeScript 项目上的新功能、补单测、修 Bug、版本比对审查、清理告警、需求拆解，`todo-web` 上的安全审查；版本比对审查与清理告警用 `runTask` 的 `history` 选项预置带日期的提交）；统计 `submit_*` 调用成功率、尝试次数、耗时、成本，输出报告到 `live/reports/`。另有 `mcp-errors.live.test.ts`（工具错误码让模型改正计划，01 §5 第 7 条）与 `permissions.live.test.ts`（只读会话的 bash 规则在真实 opencode 上的效果，D63）。辅助代码在 `live/live-app.ts`；各套件依次运行（`fileParallelism: false`）。
- 浏览器 `live/browser.live.test.ts`（v1.3 B1 的完成标准，29 §13）：示例仓库 `todo-web`（零依赖的 Node 静态服务器），新功能流程给页面加「清空」按钮并在页面预览里验证；默认免费模型（能看图）与一个没有图片输入的模型（`AW_LIVE_TEXT_MODEL`，默认 `opencode-go/glm-5.3`）各跑一次，断言任务到待合并、会话里有成功的 `browser_open` 与 `browser_click`。浏览器用开发宿主（playwright-core 的 Chromium）。
- 浏览器读取 `live/browser-reading.live.test.ts`（v1.3 B3 的完成标准，29 §13）：默认免费模型。知识问答打开网络开关，研究员用浏览器读一个要执行脚本才显示正文的本地网页并引用它，断言回答通过且 `web` 引用的摘录含页面正文；助手在任务页启动预览（确认卡片）并打开预览页签，测试扮演界面打开用户的预览并关联、把预览导航到报错的 `/broken`（`/` 保持干净，任务的页面体检才能通过），再问「这个页面为什么报错」，断言调用了 `browser_read` 且回复含控制台错误。报告写到 `live/reports/assistant-browser-reading-<时间>/`。
- 团队 `live/team.live.test.ts`（T-04、T-06）：`ts-stats` 上一位成员的两个提交，真实模型生成成员分析，断言分析完成、报告引用的都是这位成员的提交并通过校验；助手在团队页被问「近 30 天谁提交最多？谁表现最好？」，断言调用了 `team_summary`、回复含成员名，回复写到 `live/reports/team-assistant-<时间>.json` 供人看是否打分排名；再让助手分析一位成员、确认卡片后真实模型分析，结束后断言助手转述了报告并附成员页链接（`team-assistant-analysis-<时间>.json`）。
- 应用助手 `live/assistant.live.test.ts`（A-09）：让助手查明天的日期并列出项目，断言调用了 `get_current_time` 与 `projects_list`、回复含明天的日期与项目名，报告写到 `live/reports/assistant-<时间>.json`。
- 知识问答 `live/knowledge.live.test.ts` 用临时项目、带引用的回答和助手交接。等自动回合落盘后再次打开，核对仍空闲、研究轮数不变。用户只追问原问题中的代号，核对实际回复、引用和原项目状态。报告分别记录研究与助手回合。
- 助手画图 `live/assistant-charts.live.test.ts`（V-06，35 §10）：三位成员（3 / 2 / 1 个提交）的仓库，让助手统计最近 30 天每个成员的提交数并画柱状图，断言调用了 `team_summary` 与 `show_chart`、柱状图里各成员的数值与提交历史一致；再让它把内置「修 Bug」流程画成流程图，断言调用了 `show_flowchart` 且至少 3 个节点、2 条连线。报告写到 `live/reports/assistant-charts-<时间>.json`。
- 助手创建功能测试时，用 `live/assistant-project-compound.live.test.ts` 在临时双服务项目验收。用户只要求请求一次时，按实际 HTTP 动作计数，并核对同一次执行、同一步的状态与金额。不得跨请求拼接证据。
- 功能测试 `live/functional-testing.live.test.ts`：导入原用例，用已提交的 OpenAPI 契约纠正转写字段后复测，保留另一个真实失败，核对 Skill、各阶段工具、报告计数和版本。
- 桌宠 `live/companion.live.test.ts`：先验证独立生成不创建工作会话，再从 desktop 发送固定请求。核对本轮原生终态、流式正文收齐、无工具、无错误，并比较落盘答复和会话接口。报告在 `live/reports/assistant-companion-<时间>/report.json`。
- 文档处理 `live/document-processing.live.test.ts`：应用助手和任务评审员分别委派对原附件的条款提取，两端都检查工具回执和结果中的随机条款编号。助手等待该轮原生终态与事件收齐，按 partId 与 offset 还原流式分片，分别核对本轮落盘答复和应用接口返回的正文。
- 识图（U-04，`live/image-analysis.live.test.ts`）：把随机错误码写进 Chromium 生成的 PNG，用纯文本模型提问，断言通过图像处理员返回同一错误码。默认使用 `opencode-go/glm-5.3` 发起，由 `opencode-go/deepseek-v4.1-flash` 读图；可用 `AW_LIVE_TEXT_MODEL`、`AW_LIVE_IMAGE_MODEL` 指定其他模型。
- 不作为通过/失败的硬门槛（模型有随机性），但内置提示词改动的 PR 必须附 live 报告对比。

## 7. 编写规则

- 测试名描述行为：`it('拒绝包含环的计划并返回 CYCLE')`，中文英文均可，同一文件保持一致。
- 结构 Arrange / Act / Assert，一个测试验证一个行为；可以有多个相关断言。
- 测试之间不共享可变状态；每个集成测试用独立临时目录与数据库。
- 临时目录照常用 `mkdtemp(join(tmpdir(), 'aw-…'))` 创建，不在测试里各自删除：Vitest 各层的 setup（`packages/server/test/setup/temp-dir.ts`）把每个测试文件的 `os.tmpdir()`（TMPDIR，Windows 上 TEMP / TMP）指向属于该文件的一个目录，文件自己的 `afterAll` 关掉后端与进程之后整个删除；这些目录都在本次运行的一个目录里（全局 setup `temp-root.ts`），运行结束时删除，加载失败、没有运行钩子的文件留下的目录随之删除；E2E 的全局启动（`e2e/global-setup.ts`）同样把整次运行的临时目录（后端的 HOME、spec 的仓库与 Electron 配置目录、它们启动的进程的）放进一个目录，后端退出后删除；`pnpm perf` 的目录（同时是它的临时目录）在运行器退出时删除。失败的运行同样删除，排查靠 trace（§1）与日志。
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
- `opencode.skills.oc.test.ts` 验证无工具生成触及输出上限时，即便 JSON 能解析也拒绝部分草稿且不重发。正常生成后验证导出、另库导入与批准执行。`live/skill-generation.live.test.ts` 另用真实模型生成订单核对包，检查多文件及保存前的库状态，不执行模型生成的代码。`assistant.workspace-activity.int.test.ts` 和 `assistant-workspace-activity.browser.spec.ts` 验证同目录、独立目录和跨项目并行。

## 会话连续性回归

先运行 `pnpm test:int assistant.dispatch.int assistant.collaboration.int assistant.knowledge.int assistant.recovery.int`。在合成库注入发送边界的各状态，冷重启两次，核对实际输入、同一物理会话的答复与原 outbox。用 `pnpm test:oc opencode.delegation.oc` 验证单槽下无需下一条用户输入、只读汇总工具为空以及单次隔离写审批。浏览器 `shell-assistant-scroll.browser.spec.ts` 复验图表、重载及分屏。真实模型仅可用合成仓库，基线与实现使用相同模型和指令，单列接口、模型及运行环境故障。

构建后用 `pnpm exec playwright test assistant-continuity.electron --project=electron` 复验原生窗口缩放到 125% 时的长图表、消息区末尾、键盘返回与草稿。桌面用构建后的页面、preload、真实临时后端和 FakeOpencode。可将 `AW_ASSISTANT_HISTORY_SCREENSHOTS` 设为已有空目录，记录窗口度量和截图。`shell-assistant-scroll.browser` 另验证上翻后缩放不会抢回阅读位置。

### 跨项目核验

`pnpm test:int assistant.sessions.int assistant.waits.int` 校验事务、等待、代次、12 轮上限及撤权。`pnpm test:int assistant.relay.int` 专测转问、准备时补充或撤权和上游关闭。`pnpm test:int assistant.cost.int` 校验低于阈值、刚好达到、缺报和单次放行。`pnpm test:oc opencode.relay.oc` 单槽下运行三方逐级转问，核对授权可见性、四个物理会话、答复及根请求用量。`pnpm test:oc opencode.continuity.oc` 启动真实 OpenCode 与本机受控模型，三份临时仓库中分别放入授权资料、工作区对照、未分享资料和旧决定。主动请求未授权原生读写及委派，先用错误请求编号登记等待，再按原回执更正。在 13,000 输入限额下，逐步核对两边授权范围、用户限制原文、唯一 input ID、最终正文与 Git 状态。配合 `opencode.discovery.oc` 检查会话检查工具实际下发的嵌套参数示例和错误纠正。真实模型运行 `pnpm test:live assistant-session-exchange.live assistant-bound-work.live`，仅在获准的测试环境执行。以同一等待对应的一次成功投递和一份带来源正文核对随机事实、路径、返回行号和提交。跨项目目录调查还要同时核对目标回信和原会话答复。反问或补充后的短暂空闲不视作完成。

### 定时检查

`pnpm test:int assistant.task-waits.int` 验证模型对原话选择提醒或委托后的登记、项目归属、实际状态、暂停、竞争与次数。仅提醒时不得查询或附加任务状态，单次检查后拒绝续等。用 `pnpm test:oc opencode.wake.oc` 在单槽下核对实际工具、跨压缩和冷启后两次观察。普通项目任务每次唤醒只给本次观测和续等入口，拒绝再次调用检查工具。浏览器的 assistant-continuity 用例检查计数、截止、取消及审批时区。用 `pnpm test:live assistant-timed-check.live` 分别验证真实模型的项目任务复查和指定 HTTP 503 停止。首次登记只应调用一次等待工具，不能提前查任务。覆盖更正、引用、自己查看和委托一次的中英文对照。按最后一次等待编号读取最终回复，核对实际任务状态与检查次数。只使用临时项目与本地测试服务。

`pnpm test:int assistant.session-checks.int` 用本地 HTTP、真实 Git 和受控回执验证缺少目标、工作区有改动、观测值与报告相反、匹配及不匹配。浏览器从受阻回执用键盘打开原检查，核对改名和重载后的历史。

`pnpm test:int assistant.rules.int schedules.int` 使用同一 Clock 验证时区、离线合并、截止、试跑、重入、过期审批、会话归档及单槽与固定流程共存。真实模型使用 `pnpm test:live assistant-session-rule.live`。该入口先重建插件，避免旧构建缺少调用标识。`opencode.discovery.oc.test.ts` 另核对独立检查首发与续发的授权工具和参数结构，分别拒绝顶层规则字段和错误的 proposal 包装。更正后恰有一张待确认卡，批准前计划数为零。对照同一合成项目和同一指令，检查提议次数、实际提交号、试跑计次和满足后停止。

### 会话往来与定时界面

- `assistant-continuity.browser.spec.ts` 通过桌面工作台交互核对双向往来、同名选择、未完成的请求、提前继续、断联重试、材料回查、自然语言审批、全局编辑与窄窗焦点。先核对分屏中输入框能够实际获焦，再在窗口尺寸变化、媒体查询通知尚未抵达时触发返回快捷键，两个方向均检查工作台、焦点和原草稿。对齐会话、目标和实际回执，不以弹窗关闭判成功。
- `rule-draft.test.ts` 覆盖周期往返和单次时间边界。`assistant.sessions.int.test.ts` 验证审批期间改名、人工反问撤回待发、追加材料、终结待发汇总。`assistant.rules.int.test.ts` 校验活动摘要与来源归属。

### 上下文管理的复核

`pnpm test opencode.summary-source.test opencode.client.test` 验证有效历史、用户正文坐标、脱敏、协议校验和超窗分段。用 `pnpm test:int opencode.manager.int opencode.summaries.int` 验证单槽、空闲预热、并发、撤权、追加与编辑。第二段失败仍保留上一代，分段中间结果不能发布。用 `pnpm test:oc opencode.manager.oc opencode.pressure.oc opencode.pasted.oc` 连接真实 OpenCode 与受控端点。按请求用途区分同名模型，逐次核对上一份交接、新增区间、下一次业务请求中的新交接与旧资料退出。用 `opencode.recovery.oc` 对同一工具步先输出长正文再读取短文件，核对四个真实读取结果中的随机事实。单独注入业务超限和业务、管理员接连超限。管理员缩小被拒段后，核对完整新交接、实际业务请求、会话最终答案与原生代压次数。中英文访问日志每组 28 轮、每轮 180 行，检查换表达、跨周期回落、原件回查和统计结果。端点合成用量只验证关联。

仅在已核对模型、授权和计费路由后，用 `pnpm test:live assistant-manager-quality.live` 发送合成输入。各组检查三个不同截止点的生成、采用、实际模型、用量与原件回查。订单复核逐字段核对最终事实、否定及是否应当作答，每一项单独颠倒都必须失败。分开验证更正后的文件交付、伪造通知与撤权后的环境和审批、四次读取及随机封签。末轮只发「继续」时先核对磁盘内容和原件，再核对实际工具顺序与写入回执。即使额外调用工具也要保留已取得的文件证据。记录运行时、模型、采样、原答及失败。单槽只限制并发，默认同模型和显式分模型的压力数据分开记录。用 `AW_CONTEXT_EVIDENCE` 保存受控端点的对照数据，不提交完整本地日志。

`pnpm exec playwright test assistant-context-manager.browser --project browser` 从设置、工作区和输入区验证偏好保持、真实手动请求、缺测值、焦点恢复与失效来源。页面展示复杂历史的用例使用合成接口响应，原始调用和回查另以 OpenCode 套件验证。

### 中断、核实与临时会话

`pnpm test opencode.client.test` 和 `pnpm test:int assistant.dispatch.int assistant.restricted.int opencode.private.int` 验证服务端异常、跨消息片段、两次重启、待核实项超过近期记录窗口、同批多项对账和清理失败重试。用 `pnpm exec playwright test assistant-continuity.browser --project=browser` 从协作面板键盘查看对应往来，核对与手动结束后打开新请求。浏览器拦截投递及对应往来的读取接口构造待核实状态。未核实项的实际写入、双向可见、手动结束后的结果回送与重启由临时 SQLite 用例检查。

### 订单兼容的完整旅程

`pnpm test:oc opencode.journey.oc` 在三个临时 Git 仓库中，使用 OpenCode、真实 MCP 与可控的本机模型端点。单槽下用一条消息发起两项请求，核对反问、补充、服务重启后的自动汇总、发送记录及双方原文。随后用应用时钟检查插话取消、离线补一次和按条件结束。审批时给计划绑定本机合成构建，按三次实际查询的失败、仍失败和成功结果核对通知、停止与地址隔离。在已应用旧摘要的请求中断言当前事实与权限。可设置 `AW_JOURNEY_EVIDENCE` 指定临时 JSON 路径，记录合成数据、槽位、物理调用、停止原因与摘要状态。此用例不衡量外部模型能力和价格。

离线切换还需覆盖 `assistant.cost.int`、`assistant.rules.int`、`opencode.manager.int` 与两个会话浏览器用例。核实费用从当前页面消失，用量保留，受限请求仍暂停，恢复联网后能看到原值。

在 `assistant-continuity.browser` 中先填写仅适用于项目 A 的摘录，再沿用 B 的授权，验证问题保留、摘录清空且未自动发出。另在确认请求到达前归档目标，重载明确失败的审批后更换接收人，重复核对同一内容，双方只能看到同一个新请求。

### 受管窗口、冷启与延迟续做

所有合成案例使用临时 SQLite、Git、配置和监听地址。显式指定独立的 OPENCODE_DB、OPENCODE_TEST_HOME、XDG_CONFIG_HOME、XDG_STATE_HOME，禁止借用用户会话。修改插件或共享上下文代码后重建插件。每组用同一输入记录版本、模型、输出预留、配置和授权。仅向已许可的真实模型发送合成材料。

| 层次 | 常驻入口 | 断言 |
| --- | --- | --- |
| 单元 | `pnpm test packages/opencode-plugin/src/window.test legacy-history.test context/evidence.test opencode.summary-source.test` | K02–K05、K07–K08、K10。只在本地组装超限基准，覆盖纯文本、混合工具、错误和长参数，核对连续序号、工具配对和计量。固定项超过 40% 且所有批次放不下时，仍须保留能装下的最近完整批次。用 `opencode.continuity.oc` 验证两个并发请求号和错误回执可用于纠正等待。用 `opencode-plugin/src/progress.test.ts` 检查精简目录在同级保留最近调用的已授权工具，并核实字节上限。检查回查工具可选，历史消息不插入调用指令。中英文更正、连续长文、引用和其他语言须按真实来源完整进入管理员。用超大单条和嵌套转义核对分段容量及拼接顺序。交接正文中的引号、代码和换行原样保留，边界缺失、多份、夹带输出或敏感内容均拒绝。 |
| 集成 | `pnpm test:int opencode.manager.int assistant.relay.int assistant.session-list.int assistant.session-checks.int assistant.rules.int` | 失去所有者、分段未完成、重复提交、冷启、归档回滚、权限撤销、查询数量、同刻竞争、坏行、旧版释放和试跑。 |
| 真实运行时 | `pnpm test:oc opencode.ownership.oc opencode.window.oc opencode.scale.oc opencode.permissions.oc opencode.discovery.oc opencode.pressure.oc opencode.evidence.oc opencode.recovery.oc` | K01–K12。通过目录链接启动应用，核对分析员和桌宠分别只发出一次受管请求。另用 `pnpm test:live database-investigation.live companion.live` 核对单槽同一调查的查询证据、追问和桌宠独立生成。受控 SDK 请求中检查实际工具、模型响应、分发与磁盘效果。明确建单时检查每次请求中的任务指引、技能及项目与流程回执，核对只有一张待确认卡，未创建任务或修改仓库。混用发现和加载参数时不得加载，纠正后检查工具定义和未绑定预览的拒绝回执。明确要求读预览时另查第一步就有读取工具，仍受页面绑定限制。单槽同轮按工具实际送达的完整源行重建校验文件，累计唯一新增字节，扣除包装、行号和换行。每次首次收到新分片才计有效一步，同批多片只计一步。累计超过百万 token 等价值、至少 100 个实际进展步与 5 次同轮交接，冷启后收尾且只写一次。逐代核对压前和压后安全量、交接区间、回查失效及零原生代压。区分过长、认证、限流和无进展。401 直接失败。429、交接后的 503 和 HTTP 200 后的流内拒绝由 OC1 原有重试完成，核对只生成和采用一次，不触发超窗恢复。恢复步成功读到失败日志时还要核实下一次模型请求收到该文件并完成，同时保留反复读不到文件的终止对照。 |
| 业务 | `pnpm test:oc opencode.investigation.oc opencode.wake.oc opencode.journey.oc` | 固定提交检索、按行取证后再搜索并核对原始调用与回执配对、回信后收回、七次仅通知、撤权、同一检查 ID 跨等待、冷启和切换前台模型。逐次核对请求字节、模型路由、有效窗口及唯一回执，满足后再推进两个周期。 |
| 交互 | `pnpm e2e` 和构建后的 `pnpm e2e:electron` | 主会话与分屏、读屏语义、缩放、键盘、焦点、浅深主题、实际发送筛选和无账单状态。 |

- 用 `pnpm test:int decks.int` 模拟工具先返回、消息稍后结束，并行调用仍在运行，核对中删除、取消、超时及迟到成功。用 `pnpm test opencode.client.test` 核对首次读取仅取一条。用 `pnpm test:oc opencode.window.oc` 在单槽下提交一页大纲后立即制页，核对物理会话不变、两次提交与成品。用 `pnpm test:live ppt.live` 走完五页合成仓库说明，检查版式和真实函数名。

用 AW_BENCHMARK_EVIDENCE 指定基准 JSON 路径。另用 AW_LEGACY_EVIDENCE 记录三组旧历史。按字段名排序后核对消息 SHA-256，旧分项按 4 字节换算，固定项重建为对应字节的系统消息和工具目录。压前和压后均使用当前完整请求的计量方式，禁止跨口径计算节省率。真实运行时的 AW_SCALE_EVIDENCE、AW_PRESSURE_EVIDENCE、AW_WIRE_EVIDENCE、AW_DISCOVERY_EVIDENCE、AW_FACT_EVIDENCE、AW_RECOVERY_EVIDENCE、AW_JOURNEY_EVIDENCE、AW_WAKE_EVIDENCE、AW_TASK_MENU_EVIDENCE 分开保存脱敏观测。B 为同一请求裁前输入，E 为最终输入，U 单列，L 已扣输出预留。分别计算 (B−E)/B、E/L 与 (E+U)/L。受控端点报告的 usage 只用于关联验证。实模型另计主模型累计输入、缓存、管理员开销和业务成败。真实结果按代码版本、采样次数、失败与复跑记录，不用单次估算替代账单。
