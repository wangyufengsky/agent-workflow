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
