# Agent Workflow 2.0 助手评审记录

2026-12-13 归档。以下 9 项均为评审基线上的待处理项。编号用于跟踪，优先级为评审建议。修复后请逐项补上提交与验证结果。

基线为 `05a25018..aef9cb1d`，共 343 个文件，增加 46,424 行，删除 881 行。包含 #267 日常工作台、#268 项目开发、#269 协作和交接，以及 #270 记忆回复时序测试修正。#269 合入后的主线检查曾失败，#270 合入后主线检查通过。范围参见 [2.0 设计](../../50-agent-workbench-v2.md)、[编码规范](../../06-coding-standards.md)、[测试规范](../../07-testing-standards.md)。

## 验证边界

上轮定向集成测试已有用例 49/49 通过，含解除 Chromium 启动环境限制后重跑的 7 条。另在隔离副本中增加以下 3 条行为回归用例，3 条均在基线失败。使用真实 Git、SQLite、临时文件及脚本，模型由项目的 FakeOpencode 替代。审查没有重跑全量 `pnpm verify`、桌面 E2E 或跨平台 CI。

- [回归测试补丁](v2-review-tests.patch)仅含 R01、R02、R04。未应用到产品工作树。另附[失败输出](regression-results.txt)，已替换临时根目录名。
- 在基线的干净开发副本中，从仓库根目录执行以下命令。前两行分别检查和应用测试补丁。修复后预期 3 条全部通过。R03 的传输模拟未收录在补丁中。

```sh
git apply --check docs/review/assistant-v2-2026-12-13/v2-review-tests.patch
git apply docs/review/assistant-v2-2026-12-13/v2-review-tests.patch
pnpm test:int assistant.history.int assistant.tasks.int skill-runtime.int -t '工作区交接不携带|开发对话切换分支后|开发对话的 Skill 保留'
```

下文的服务端路径相对 `packages/server/src/modules/`，前端路径相对 `apps/web/src/features/assistant/`。行号以 `aef9cb1d` 为准。

## P1 · 建议优先修复

### R01 · 开发对话运行 Skill 可能覆盖仓库文件，且报告未进入会话

**集成复现。** Direct / Build 仓库预置内容为 `USER-REPORT` 的 `report.txt`，运行已批准、按 `AW_OUTPUT_DIR` 写同名报告的脚本。原文件被替换为脚本输出，会话目录和附件均无报告。

- 定位于 `assistant/assistant.service.ts:260,524,1201,1214–1221` 与 `skills/skill-runtime.ts:122`。Build 将工作区作为执行目录，两项环境变量指向同处，附件收集却读取 `filesDir(id)`。
- 验收时保留项目工作目录及 `AW_WORK_DIR`，会话的 `AW_OUTPUT_DIR` 指向它自己的产物目录。原文件不变，报告在会话可下载，普通对话与任务节点的原有产物路径不变。不增加一次写入审批。

### R02 · 开发对话切分支后，转任务仍默认使用旧提交

**集成复现。** 从 main 打开 Direct 对话，切到 feature-demo，提交 demo.txt，工作树干净。打开转任务并按默认值创建，草稿分支、提交及任务的 `git.baseCommit` 仍属 main。新任务缺失最新提交。

- 定位于 `assistant/assistant.workspaces.ts:58–81,144–157`、`task-transfer.tsx:148`、`assistant/assistant.transfers.ts:85–97`。初建时的基准被当成当前工作树状态。
- 验收时从当前工作树读取 HEAD，分离头指针也展示准确 SHA。保留用户主动指定的其他基准和已有版本检查。确认后核对任务实际基准及文件内容，不能只验证表单。

### R03 · 终端连接建立前断开，可能遗留远端 PTY

**客户端传输模拟复现，未连接真实 PTY。** 创建成功后让 WebSocket 在打开前关闭，延迟子进程清理。连接失败路径先将 done 置真，异步清理恢复后跳过 `pty.remove`，本地引用已丢失。

- 定位于 `opencode/opencode.pty.ts:42–48,74–88`、`assistant/assistant.terminals.ts:109`。
- 验收时让连接失败和关闭事件共用一次清理。远端仍存在时释放一次，本地通知一次。覆盖正常退出、提前断开和断开时延迟清理，随后用真实终端核对资源回收。无需常驻轮询。

## P2 · 后续处理

### R04 · 切换工作区时已撤销的指令重新进入模型上下文

**集成复现。** 一轮编辑两个文件，撤销后文件已恢复，界面已标识撤销。携带上下文进入隔离工作区，下一轮实际传给 FakeOpencode 的提示仍包含“同时改两处”。这证明了旧文本回流，未证明模型会再次执行。

- 定位于 `assistant/assistant.service.ts:1300,1345,1434`。对照 `assistant/assistant.history.ts:194` 分叉已有的过滤逻辑。
- 继续、交接和分叉复用有效历史视图。检查下一轮提示中无撤销内容，重做后恢复，原始记录仍可查看。

### R05 · 仅有被忽略的构建产物也阻止释放工作区

**代码走查与体验建议。** `assistant/assistant.workspaces.ts:239–243` 使用 `--ignored=matching` 并拒绝任意非空结果，见前端 `development-workspaces.tsx:59`。安装依赖或构建后，node_modules、dist、target 可能让已提交工作区无法正常释放。

验收应区分未提交改动、占用和被忽略文件。显示具体阻塞项，给出直接可用的处理入口。仅含可重建产物时能完成释放，含 .env 等本地资料时用户能保留它们。不能盲删所有忽略文件。

### R06 · MCP 服务名前缀相近会误拒绝启用

**静态发现。** `assistant/assistant.workspace-tools.ts:154–161` 用前缀判断冲突。git 和 git_lab 共存时，git_lab 的独有工具也可能被拒。

按运行时实际规范化后的完整工具名判断冲突，保留内部命名空间。验收同时覆盖不同名均可用，以及真实同名能明确指出冲突。

### R07 · MCP 工具列表读取失败，界面只收到通用英文提示

**静态发现。** `assistant/assistant.workspace-tools.ts:140–148` 捕获 tools/list 失败后存入英文字符串并按成功返回列表，见前端 `workspace-tools.tsx:158`。用户难以判断是连接失败还是工具获取失败。

复用现有 AppError 与中文文案，保留已连接状态和可操作的失败原因，避免暴露凭据。验收覆盖读取失败、修正配置后重新检查成功，其他服务仍可用。

### R08 · 保存自定义 Agent 时随关联会话数逐个查询

**静态发现，未做性能实测。** `assistant/assistant.agents.ts:75–77` 逐个 owner 校验委派范围、发布时又加载会话数据。历史会话增长后出现 N+1 查询风险。

在多会话样本下记录保存时的查询数，批量读取关联信息，复用发布所需数据。验收确认查询次数不再按会话逐条增长，必要的逐会话通知与忙碌限制仍有效。

### R09 · 手动选择或强制启用大 Skill 时可能耗尽上下文

**静态风险，未对真实模型做超限测试。** `skills/skill-markdown.ts:57`、`packages/shared/src/constants/limits.ts:269–270`、`assistant/assistant.service.ts:1613`。自动发现使用摘要，手选或强制路径可将最多 5 份各 1,048,576 字符的正文注入系统提示。字符数不等于 token 数。

验收覆盖小正文直接使用、大正文按需分段读取、后段指令与关联资料仍可取。保留强制 Skill 的执行语义，不靠降低导入上限解决。

## 产品观察 · 单独讨论

此前 1440 px 截图中的应用导航、会话、正文和右栏约占 210 / 247 / 553 / 430 px，正文只有约 38%。[助手前端比较稿](../../design/assistant-prototype/index.html)用于讨论合并导航、任务展示和按需分屏。此项独立于上述 9 条，设计稿中的任务、进度与完成状态均为演示数据。

## 补充验证 · 浏览器登录交接

2026-12-13，基线 `aef9cb1d`。本条独立于 R01–R09。结论为登录交接的完成时延需排查，尚未定位到产品或测试的根因。

- `pnpm build` 成功。真实 Electron、Chromium、本机临时网页及独立数据目录，模型使用 FakeOpencode。未连接真实模型或用户登录态。
- 首轮 4 条 Electron 测试通过 3 条。个人页签筛选确实改变页面，接管、交回和撤销通过。同一原生测试页签观看和按需截图通过。助手与任务预览并排及解除关联通过。
- [登录交接用例](../../../e2e/browser-case-handoff.electron.spec.ts#L95)首轮和单独复跑均在默认 5 秒内未看到「步骤 1 · 检查登录结果 · 通过」。此前已检测到测试登录 Cookie，点击继续并移除原生视图后返回流程画布。在临时配置中把断言等待上限放宽至 20 秒、用例总上限放宽至 45 秒后，单次运行通过，含最终 Cookie 清理。25.3 秒是该次用例总耗时，不能视作页面等待时长。
- [普通任务预览](../../../e2e/task-preview.browser.spec.ts)两条浏览器用例均通过，其中一条验证动作列表和打开页面后的画面可解码。
- 排查时分开记录「继续测试」、后端步骤完成、前端收到事件和结果卡出现的时间，确认延迟发生在哪一步。未修改原测试时限及产品逻辑。

```sh
pnpm build
pnpm exec playwright test browser-evidence.electron.spec.ts browser-case-handoff.electron.spec.ts user-preview.electron.spec.ts --project=electron
pnpm exec playwright test browser-case-handoff.electron.spec.ts:5 --project=electron
pnpm exec playwright test task-preview.browser.spec.ts --project=browser
```

对应的[浏览器交互方向与模式讨论](../../design/assistant-prototype/decisions.md)单独记录。

## 第一批复验记录

起点 `aef9cb1d`。甲负责 Skill 和历史，乙负责 Git、终端和目录，丙负责 MCP、Agent 保存、登录交接。主 Agent 复验下表并串联各路径。表中短文件名对应 `packages/server/src/modules`、`e2e` 和 `live`，命令见表后。

| 编号与负责人 | 基线 → 修复 | 原行为和根因 | 主 Agent 实测与证据 |
| --- | --- | --- | --- |
| R01 甲 | aef9cb1d → cd76adec | 开发脚本的输入与输出共用项目目录，覆盖了同名报告 | `skill-runtime.int`、`assistant.workspace-journey.int`。原件字节和暂存区不变，附件下载为新报告，普通会话和任务各用自己的目录 |
| R02 乙 | aef9cb1d → 1ff2b571 | 切分支后仍沿用建工作区时的引用 | `assistant.tasks.int` 和 [核对基准](verified/workspace-transfer-dark.png)。实际任务 HEAD 与新提交文件一致。手选、分离、同提交换分支、提交移动和重复请求均验证 |
| R03 乙 | aef9cb1d → 7ac87912 | 建连前断开和清理延迟时，关闭路径遗漏或重复 | `opencode.pty.test` 控制连接和清理次序，`assistant.commands.oc` 用真实 PTY 检查回收、中文输入和相邻终端 |
| R04 甲 | aef9cb1d → cd76adec | 恢复和分叉使用原始尾段，撤销内容再次进入请求 | `assistant.history.int`、`assistant.continuation.int`、串联测试捕获请求。撤销段先排除再取最近消息，恢复能见，历史证据仍在 |
| R05 乙 | aef9cb1d → 1ff2b571 | 依赖和本地资料一起阻止释放。开发中另复现复合文件名误删 | `assistant.development.int`、[释放预览](verified/workspace-release-light.png)。真实 Git，纯产物可移除，嵌套 .env、私人文件、未知文件保留。占用、改动可定位，分支及相邻工作树保留 |
| R06 丙 | aef9cb1d → 1ff2b571 | 前缀相似被误判为工具冲突 | `assistant.workspace-tools.int`、`opencode.collaboration.oc`。真实 MCP 分别调用 git 与 git_lab，完整同名才冲突，保留已有授权和内部名称保护 |
| R07 丙 | aef9cb1d → 1ff2b571 | 枚举失败返回成功空列表 | `workspace-mcp.electron`。已连接服务报 409，另一个授权不变，修正后重新检查并成功授权。[浅色](verified/reports-codex.png) · [深色](verified/reports-default.png) |
| R08 丙 | aef9cb1d → cd76adec | 保存时按关联会话重复查询约束和通知所需数据 | `assistant.agents.int`、`assistant.collaboration.int`。关联会话逐个收到通知，无关会话不变，仍拒绝忙碌及越权修改。查询对照见下 |
| R09 甲 | aef9cb1d → cd76adec | 未计入所选包的合计开销，首包携带全部正文 | `skill-context.int`、`skill-runtime.int`、`opencode.skills.oc`。短正文保留，长指令与资料分开续读，固定版本脚本可运行，旧单文件仍可读。真实模型对照见下 |
| L01 丙 | aef9cb1d → db69f5b2 | 交还响应早于任务结果，原用例立即查结果卡 | `browser-case-handoff.electron`。同一次尝试的事件、[结果卡](verified/handoff-result.png) 与 Cookie 均已核对。历史长尾未重现，不能据此归因或宣称提速 |

**开发会话串联**。主 Agent 编写并执行 [工作区旅程](../../../packages/server/src/modules/assistant/assistant.workspace-journey.int.test.ts)。用同一仓库保留人工暂存内容，切分支提交后生成报告，编辑并撤销，转任务，携带会话进入隔离目录，关闭终端并释放。Git、SQLite、脚本与下载为真实输入输出，模型请求、编辑事件和终端用 FakeOpencode。另以真实 OpenCode 1.19.0、脚本模型、真实 PTY、Electron 和本机网站验证进程边界。

**R08**。同一深度 0、同一批合成数据，记录保存请求中 SQLite prepare 的语句数，包含一次写入。1 / 50 个关联会话分别从 17 / 605 条降到 14 / 14 条。委派关系读取 3 / 150 → 1 / 1，轮次读取 1 / 50 → 1 / 1。单次耗时 3.083 / 44.750 ms → 3.535 / 2.344 ms，仅作观察。

**L01**。原配置复验，合成尝试 `743f9598-f634-498c-b238-2dfabb1e6d90`。从点击继续起算，交还响应 589 ms、尝试结束 619 ms、窗口收到尝试事件 637 ms、收到任务待验收状态 672 ms、观察到原生视图离开 709 ms、结果卡可见 753 ms、确认 Cookie 为空 755 ms。早期探针另一次在 594 ms 交还后，610 和 622 ms 仍查询到运行中。未沿用评审的延长时限，探针结果与正式用例分开。

**界面复验**。五个主题在 1024×700、1280×800、1440×900 分别检查释放与转任务对话框，30 组无横向溢出，键盘焦点和按钮中心命中。最小窗确认释放 x=423.5–499.5、y=511.2–541.2，核对基准 x=486–562、y=216.8–246.8。缩窗时旧标题属性先于左右栏折叠，现等待折叠按钮出现再同帧核对边界。桌面工具页等待 OpenCode 进入运行中再打开清单。

**R09 对照**。5 份接近单包上限的指令，记录送给 FakeOpencode 的 system 文本字节数。手选 5,243,635 → 1,727，流程强制 5,243,922 → 2,014。真实模型使用 macOS、OpenCode 1.19.0、`deepseek/deepseek-flash`，基线仅加入相同测试夹具。合成输入 20,577 个字符，末段随机值不在请求文本中。下表为 `assistant-skill-reading` 的脱敏报告，时间为 UTC。

| 运行 | 结果 | 模型轮耗时 | 用量记录（输入 / 输出 token） |
| --- | --- | --- | --- |
| 12 月 12 日 17:41:45，基线 | 全文直接命中 | 3,282 ms | 57,307 / 10 |
| 17:42:07，只有下一页偏移 | 模型误用 read，提出 Shell 请求，未授权，测试到时失败 | — | — |
| 17:45:29，增加下一次调用参数 | 读取四页后误以为重复段落已经结束，未命中 | — | — |
| 17:47:29，补充全文长度与续读说明 | 六次 load，偏移为 0、4096、8192、12288、16384、20480，末段命中 | 8,644 ms | 57,991 / 657 |

分页减少初始注入。此例要读完整篇，整轮实际更慢，不能据单次结果推断成本下降或模型总能遵守指令。

```sh
pnpm test opencode.pty
pnpm test:int assistant.development.int assistant.history.int assistant.tasks.int assistant.terminals.int assistant.collaboration.int assistant.agents.int assistant.workspace-tools.int skill-runtime.int skill-context.int assistant.workspace-journey.int assistant.continuation.int
pnpm build
pnpm exec playwright test shell-assistant-workbench.browser.spec.ts assistant-development.browser.spec.ts workspace.browser.spec.ts task-preview.browser.spec.ts task-transfer.browser.spec.ts assistant-collaboration.browser.spec.ts --project=browser
pnpm exec playwright test browser-evidence.electron.spec.ts browser-case-handoff.electron.spec.ts user-preview.electron.spec.ts personal-browser.electron.spec.ts workspace-mcp.electron.spec.ts --project=electron
pnpm test:oc assistant.commands.oc opencode.skills.oc opencode.collaboration.oc
# live 使用已配置且获准计费的测试模型
AW_OC_TEST_MODEL=deepseek/deepseek-flash pnpm test:live assistant-skill-reading.live
```

### 网站登录夹具退出复验

`bc91c7d4` 的桌面全量中，HTTP 认证和后续读取成功，随后 [网站登录用例](../../../e2e/site-login.electron.spec.ts) 在 `afterEach` 关闭应用超过原 30 秒。与 L01 的任务结果等待分开记录。

[预览夹具](../../../e2e/fixtures/user-preview/main.cjs) 在窗口仍打开时先通知后端退出，顺序与 [17 §3.5](../../17-cross-platform.md) 相反。用临时 TCP 转发保留窗口正在发往测试后端的未完成导航请求，客户端断开时同步关闭上游。原夹具未在默认 5 秒断言窗口里退出，探针清理连接后才关闭窗口。对齐正式应用后，约 5 ms 浏览器和上游连接均已断开，109 ms 观察到窗口关闭，190 ms 进程正常退出。另以独立连接观察到默认会话先释放、后端随后关闭。测试核对退出码并等待临时站点清理完成。未更改产品、时限或重试。最初的超时未留下具体连接栈，不能认定与探针完全相同。

## 第二批复验记录

沿用第一批主线 `403165ab`。以下是 macOS 上的定向复验，完整候选、CI、失败与修复记录见本批 PR。

| 编号与负责人 | 起点 → 实现 | 原因与改动 | 主 Agent 定向复验 |
| --- | --- | --- | --- |
| A01 甲 | 403165ab → b1f33c09 | 原界面偏好限制路由和工具。撤除全局模式，操作由原风险策略和会话角色决定 | `assistant.unified.int`、`tasks.list.int`、`unified-navigation`。无旧键、simple、pro 的 MCP 清单一致，实际 git_status 命中临时 HEAD。只读角色即使选完全访问仍不能写设置。七类深链可打开，跨项目任务计数独立于分页 |
| A02 乙 | 403165ab → b1f33c09 | 独立导航与会话栏重复，历史子会话与分叉缺少明确区分。按真实委派关系定位 | `unified-conversation`、`shell-assistant-workbench`。重名项目按路径区分，五条后可展开，置顶、归档恢复、跨页正文搜索、分叉与旧子会话均可找回。待授权时切换会话再回来，审批仍指向原请求 |
| A03 乙 | 403165ab → b1f33c09 | 输入、阅读位置和表单生命周期分散。按会话保留编辑内容，清除已成功转交的弹窗 | `unified-conversation`、`workspace`、`task-transfer`。中文选词不发送，换行、附件、文件引用、模型用量、后台回复与阅读位置通过。转任务后回到讨论，原表单不再挡住正文 |
| A04 甲 | 403165ab → b1f33c09 | 运行状态与设置入口分散。复用真实状态事件，保留设置校验与凭据处理 | `unified-navigation` 以六种契约响应验证两条路由。`runtime-status.electron` 观察查看不换进程，主动重启后从运行中到启动中再回运行中。设置、请求头和项目经重启核对 |
| A05 丙 | 403165ab → b1f33c09 | 单面板切换丢失对象位置。以会话和真实资源为标识组织有序标签 | `assistant-tabs` 浏览器与 Electron，`workspace-acceptance`。同文件跳行复用、不同工作区同名隔离，键盘与拖动排序、溢出菜单、关闭相邻、分屏和焦点通过。两个真实 PTY 收起后续输，显式结束一个不影响另一个 |
| A06 丙 | 403165ab → b1f33c09 | 控制动作与观看入口分离。复用原生页签、动作定位和尝试归属，普通工作流单独提供回放 | `assistant-browser`、`browser-evidence`、`personal-browser`、`task-preview`。真实字段变化、接管交还与撤销、同网址并行、125% 缩放指示与遮挡、独立窗口和三帧回看通过。L01 在原断言时限内显示通过并清空测试 Cookie |

### 实际旅程和边界

- [主会话亮色](verified/reading-codex.png) · [暗色](verified/reading-default.png) · [长列表亮色](verified/history-codex.png) · [暗色](verified/history-default.png)
- [1440 分屏亮色](verified/split-1440-codex.png) · [暗色](verified/split-1440-default.png) · [1280 自动让出左栏](verified/split-1280-codex.png) · [1024×700 文件覆盖栏](verified/split-1024-default.png)。使用合成数据与 FakeOpencode。最小窗口检查完整菜单、文件区、引用与输入边界。引用后焦点回到草稿。
- [串联旅程](../../../e2e/daily-workbench.electron.spec.ts) 使用本机真实 OpenCode、脚本模型、临时 Git 工作区、PTY 和本机测试站点。A 等待 Skill 授权，B 写中文多行草稿，从搜索回到 A 允许一次。查看报告，读写、撤销和恢复临时文件。终端保留半条命令，在同一页登录并交还，收起后去设置切换主题。返回核对已登录页面、控制范围、B 的草稿和原始会话，再补齐命令，检查测试文件结果及转任务回跳。
- [登录交接](../../../e2e/browser-case-handoff.electron.spec.ts) 本次点击继续后的时间分别为恢复 590 ms、尝试结束 612 ms、收到尝试更新 623 ms、收到任务更新 664 ms、移除视图 696 ms、结果可见 739 ms、Cookie 清空 740 ms。整条用例耗时 4.6 s。真实站点与第三方账号未参与。
- [分支查询 live](../../../live/assistant-branches.live.test.ts) 用相同的 macOS、OpenCode 1.19.0 和 DeepSeek `deepseek/deepseek-flash`，每次创建临时仓库与随机本地分支。第一批同树候选 `10f859ca` 在普通对话未调用工具，要求切换模式，单轮 2969 ms。去除界面过滤后调用一次 `git_branches`，命中实际分支，工作目录干净，单轮 2661 ms。各一次采样说明可达性，模型选工具及耗时会波动。原始模型报告留在本机，避免带出路径和会话标识。
- 新版存储读取时仅剔除已废弃的 `ui.mode`，原行留给旧版本，写入该键返回 400。无新表或数据迁移。用原配置对比主题、模型、授权、请求头、站点、网络、调度与项目，保存启动动画偏好后重启确认。第三批才接入协作摘要、问答、PPT、任务标签及新委派流程。

```sh
pnpm test:int assistant.unified.int tasks.list.int assistant.mcp.int assistant.recovery.int settings.int assistant.development.int assistant.history.int assistant.tasks.int assistant.terminals.int assistant.collaboration.int skill-runtime.int
pnpm build
pnpm exec playwright test unified-navigation unified-conversation workspace-acceptance assistant-tabs shell-assistant-workbench task-transfer task-preview --project=browser
pnpm exec playwright test daily-workbench runtime-status assistant-tabs assistant-browser browser-evidence browser-case-handoff personal-browser user-preview --project=electron
# 仅在已配置并获准使用真实模型的合成测试环境中执行
AW_OC_TEST_MODEL=deepseek/deepseek-flash pnpm test:live assistant-branches.live
```

### 首次全量失败与版本往返

首个候选 `fa52a53b` 的本机集成测试与 [Linux 集成第二片](https://github.com/wangyufengsky/agent-workflow/actions/runs/49017468372/job/150770894273) 同处失败。旧的 `assistant.int.test.ts` 要求提示词包含 `Interface mode: simple`。改为逐项检查目录、原有授权、时间、时区和页面，并明确排除中英文界面模式。主 Agent 实际运行 `pnpm test:int assistant.int`，21 项通过。原生页授权后回到主页另核对助手抽屉已退出、页面只有一个发送按钮。

用 `git archive` 取 `aef9cb1d` 和 `fa52a53b` 的服务代码，分别用同一锁文件离线安装。以临时应用的真实 HTTP 操作、SQLite、Git 与 FakeOpencode 给 simple、pro 各建一套合成资料。每份有一段九轮跨页归档对话、一段带按行附件的开发对话、一个已完成的只读委派和两条任务交接，其中一条来源已删除。关停后复制整个数据目录，仓库保留原位，分别在新版打开、保存启动动画偏好、重启。再用旧版打开更新后的另一份副本。

两组均通过。迁移序号均为 `0072_agent_collaboration`，原模式行留存，旧版可以读回，其他设置、请求头、项目、来源序号、已删除来源的不可用状态、草稿任务、委派结果与附件均一致。对比四个阶段的附件 SHA-256，simple 前十位 `29476c2464`，pro 前十位 `079181334b`，原项目 Git 状态均干净。这个结论只适用于该合成样本。正式回退仍须保留同一时间点的数据库、附件和会话目录，另存升级后的增量。

[Claude Code](https://github.com/wangyufengsky/agent-workflow/actions/runs/49017468372/job/150770894453) 与 [DeepSeek](https://github.com/wangyufengsky/agent-workflow/actions/runs/49017468372/job/150770894394) 的失败轨迹均指向同一处选中行。带色背景上误用图标强调色，正文对比度分别只有 4.45、4.35。选中态保留背景并改用现有文字令牌 `--accent-ink`，保留原走查规则和阈值。上面的截图已从复验时的临时项目重新采集。

主 Agent 重新构建并单独运行 J9 的 Claude Code 和 DeepSeek 两套主题，均已通过。[浏览器第一片](https://github.com/wangyufengsky/agent-workflow/actions/runs/49017468372/job/150770894276) 的 640 宽设置页另有一处排版问题。自适应收起侧栏后旧表单两列仍可挤在同一行。按模型和强度控件需要的空间调整弹性宽度，原 `model-effort.browser.spec.ts` 两条用例在 1280 宽对齐、640 宽换行，重新加载后仍保留选择。
