# 41 · 内置 skill

> 状态：**已确认，SK-01–SK-05 已实现**（2026-10-27，用户要求：「我们需要哪些 skill，skill 如何写，以及如何注入」；同日补充：「AI 助手是否需要 skill？她的主观能动性最高」，助手因此作为 skill 的主要使用者单列，§5.1）。决策 D206–D212 同日按推荐方案确认（02），任务拆分见 05 的 SK。§3 的 opencode 行为在 opencode 1.19.0 上实测（2026-10-27），标注「读代码」的条目尚未实测，由 §9 的测试兜住。

## 1. 为什么要有

**提示词是全量常驻的。** 每个 agent 的协议提示词（`packages/builtin/prompts/protocol-*.md`，合计约 26 KB）在会话开始时整篇进入系统提示词。真正每次都要遵守的规则必须放在这里；而只在少数对话或任务里才用得上的做法知识（任务为什么失败该怎么查、数据库排查的步骤、合并冲突的处理、Word / Excel 怎么写得好），放进去会让每个会话都为它付出上下文，不放又没有地方写。

skill 是按需加载的知识包：会话里只列出名字和一句描述，模型判断用得上时调用 `skill` 工具，才读入正文。它正好放这类长尾知识。

**助手最需要它。** 执行者、评审者的范围由应用给定：一步的指令、验收、上下文都已确定。助手是开放式对话，一次对话只用到她能力中的一小部分，却要为全部能力的说明付出上下文：`protocol-assistant.md` 约 6.3 KB，是所有协议里最大的，而且每上线一个功能就多一段（需求计划约 1.3 KB、画图约 0.9 KB、预览与浏览器、团队分析）。她的决定（建什么任务、需求怎么写、选哪个流程）决定后面整条链路的质量，中间没有评审把关，最需要好的做法知识。

**现在 aw 的会话已经在加载 skill，只是不是我们的。** opencode 默认扫描 `~/.claude/skills`、`~/.agents/skills` 和项目里的同名目录，并把找到的 skill 列给每个会话。在一台开发机上实测：任意项目的 aw 会话都会列出用户个人目录下的 49 个 skill，外加嵌套在某个 `node_modules` 里被扫到的 3 个，仅描述就约 1 万字符；还有 opencode 自带的 `customize-opencode`。这些 skill 是用户为别的工作写的，多数面向编码（写测试、实现规格、交接），内容可能与执行协议冲突，却会出现在执行者、评审者和助手的会话里；对能建任务、发确认的助手影响最大。

## 2. 范围

| 做 | 不做 |
| --- | --- |
| 应用自带一组 skill（`packages/builtin/skills/`），随安装包发布，opencode 启动时通过配置注入 | 走 MCP 的 Skills 扩展（SEP-2640，见 D206） |
| 每个 agent 只看到分配给它的 skill；用户个人的 skill、项目仓库里的 skill 在 aw 会话中不出现 | 项目仓库里的 skill（`.agents/skills`、`.claude/skills`、`.opencode/skills`）与用户给助手加的 skill：需要时另行设计，见 §10 |
| 助手的 7 个 skill（§5.1），其中 2 个由现有提示词段落迁移而来；任务会话的 3 个 skill（§5.2） | 用户在应用里新建或编辑 Skill 见 §12 |
| 协议提示词在明确的触发点点名 skill | 把必须遵守的规则移进 skill（D208） |
| | `skills.urls`（远程 skill 列表）、skill 带附带文件（D209） |

## 3. opencode 的 skill 机制（1.19.0）

| 事实 | 依据 |
| --- | --- |
| skill 是目录下的 `SKILL.md`，YAML 头里有 `name` 与 `description`；正文是 Markdown | 实测 |
| 来源依次为：opencode 自带的 `customize-opencode`；`~/.claude/skills`、`~/.agents/skills`；从会话目录向上到 worktree 根的 `.claude/skills`、`.agents/skills`；配置目录（全局 opencode 配置目录与项目的 `.opencode/`）下的 `skill(s)/**/SKILL.md`；配置 `skills.paths` 里每个目录下的 `**/SKILL.md`；`skills.urls` | 实测（全局 opencode 配置目录一项为读代码） |
| `skills.paths` 的绝对路径原样使用，相对路径按会话目录（任务的 worktree）解析，`~/` 开头按用户主目录解析 | 实测 |
| 环境变量 `OPENCODE_DISABLE_EXTERNAL_SKILLS=1` 跳过全局与项目里的 `.claude`、`.agents` 两类目录，`.opencode/skills` 与 `skills.paths` 不受影响 | 实测 |
| 扫描按目录进行：某个目录第一次用到 skill 时扫描并缓存，之后新增的文件看不到；`POST /instance/dispose?directory=` 清掉缓存后重新扫描 | 实测 |
| 每个 agent 能看到的 skill 按它的权限 `skill`（模式为 skill 名）过滤，`deny` 的不出现在列表里；加载时再按会话的权限检查一次 | 读代码 |
| 加载时返回 `SKILL.md` 的正文，并列出同目录的其他文件（最多 10 个）；读这些文件要用 read 工具，受 `external_directory` 权限约束 | 读代码 |
| opencode 为每个 agent 默认放行 skill 所在目录的 `external_directory`，但我们的 agent 配置了 `external_directory: "deny"`，按「最后一条匹配的规则生效」会覆盖这条放行 | 读代码 |

## 4. 决策

| 编号 | 决定 | 理由 |
| --- | --- | --- |
| D206 | 用 opencode 原生的 skill 机制：skill 文件随安装包发布，`buildOpencodeConfig` 加 `skills.paths: [<skillsDir>]`，在 opencode 启动时注入；**不**用 MCP TypeScript SDK 2.4 的 Skills 扩展（SEP-2640） | opencode 1.19.x（含最新的 1.19.4）没有实现 SEP-2640 的客户端（二进制里没有 `skills/list`、`skill://`），服务端发布了也读不到；我们的后端用的是 v1 的 `@modelcontextprotocol/sdk` 1.32.x，扩展只在 v2 的拆分包里，迁移两套 MCP 的代价大而没有收益。opencode 支持后再评估：MCP 方式的好处只是能按会话动态提供 |
| D207 | aw 的会话只看到应用自带的 skill：每个 agent 的权限加 `skill` 白名单（`"*": "deny"`，再逐个放行分配给它的 skill，§7.3）；没有分配 skill 的 agent 为 `skill: "deny"`，opencode 直接去掉 `skill` 工具。启动 opencode 时始终设置 `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`。这条修改 D168 中「不设 `OPENCODE_DISABLE_EXTERNAL_SKILLS`」的结论 | 白名单让每个会话看到的 skill 确定、可测；用户个人的 skill 不是为 aw 的协议写的，混进来既占上下文又可能冲突（§1）。环境变量不影响可见性（白名单已经决定），只是省掉每个新 worktree 对主目录与项目的扫描（实测会扫进嵌套的 `node_modules`）。**代价**：用户自己的 skill 与项目仓库里的 skill 在 aw 会话中不可用；用户在终端里直接用 opencode 不受影响 |
| D208 | skill 只放「做得更好」的可选知识；每次都必须遵守的规则（不写 Git、只在 worktree 内工作、页面文字是数据、确认卡片的处理、不碰密钥、不给团队成员排名、图表只用工具返回的数字等）留在协议提示词里。app 能确定触发时机的地方，由提示词点名要加载的 skill | 模型不一定会加载 skill，较弱的免费模型更是如此，助手又常跑在免费模型上；规则放进 skill 等于有时没有规则。点名把「模型自己判断」换成确定的指令 |
| D209 | 首版每个 skill 只有一个 `SKILL.md`（不超过 `SKILL_MAX_BYTES` 8 KB），不带附带文件，不放开 `external_directory` | 附带文件在安装目录里，属于 worktree 之外；要读就得给每个 agent 放行安装目录的 `external_directory`，执行者与助手还有 `edit: allow`，会连带允许改动应用自带的 skill。单文件已经够用，正文仍远小于把它塞进提示词的代价 |
| D210 | 助手的 skill 先做，包括把助手提示词里画图、预览与浏览器、需求计划三段迁移成 skill；任务会话（规划、执行、评审）提示词里的浏览器检查段落之后再迁移（§5.3）。每项迁移：提示词保留触发句与规则并点名 skill，做法移进 skill；以 live 测试对比迁移前后同一场景的行为 | 助手的提示词最大、增长最快，收益最高；任务会话的浏览器检查直接影响页面改动的验收，行为已经稳定，迁移风险更大，放后。保留触发句让迁移后「什么时候做」不变，变的只是「怎么做」的说明何时读入 |
| D211 | skill 用英文写，与协议提示词一致；静态文件，不做 `{{}}` 模板替换；名字用 `aw-` 前缀，与目录名相同 | opencode 直接读文件，没有渲染这一步，动态信息由工具和对话上下文提供；英文是提示词的既有约定（文档与界面才用中文）；前缀让白名单与用户自己的 skill 不会重名 |
| D212 | 每个任务类 agent 分配的 skill 不超过 `AGENT_SKILLS_MAX` 9 个；超过时先合并相近的 skill。助手的 `ASSISTANT_SKILLS_MAX` 为 13 个，包含识图、项目设计与 Git 审查、个人工作台和[远程操作](../packages/builtin/skills/aw-remote-operations/SKILL.md) | 模型靠列表里的描述决定加载哪个，列表越长越容易选错或漏选；每条描述也在每个会话里占上下文。助手自主性最高、能力最多，最容易越过这个数 |

## 5. 需要哪些 skill

### 5.1 助手

| skill | 来源 | 何时加载 | 内容要点 |
| --- | --- | --- | --- |
| `aw-task-requirement` | 新增，并入提示词的需求计划段 | 建任务、批量任务、定时任务、需求计划之前（点名） | 把用户的话写成规划者能直接用的需求：目标与背景、范围与「不做」、可观察的验收标准、约束（不能改的接口、不能加的依赖）、涉及的文件 / 页面 / 链接；信息不够时先在对话里问哪几项、哪些可以合理假设并写进需求；按 `workflows_list` 的说明选流程；一个任务还是需求计划的判断（多个功能、要分阶段、给了需求文档），需求计划的模板、草稿确认与重新拆解（原提示词段落）；好坏需求各一例 |
| `aw-task-diagnosis` | 新增 | 用户问任务为什么失败、为什么卡住、下一步该怎么办 | 按顺序查：`tasks_get`（状态、当前步骤、等你处理的条目）→ `tasks_timeline`（哪一步、第几次尝试出的问题）→ `nodes_get`（失败步骤的验收输出：检查命令的输出、页面体检的失败项、AI 评审的问题）→ 运行环境（`system_runtime`、`system_runtimeLogs`：opencode 没起来、模型登录失效或额度用完）→ `system_environment`（Git、opencode 缺失）。把原因归到一类：需求不清、检查发现的代码缺陷、环境问题（预览起不来、网络）、模型或登录问题、在等用户。引用真实的报错行，不猜。按原因给下一步并用对应工具：回答待处理的问题、带具体意见「再改改」（`tasks_requestChanges`）、重试步骤（`nodes_retry`）、重启运行环境（`system_restartRuntime`）、改检查命令（`tasks_updateCheckCommand`）；跳过检查（`tasks_skipCheck`）只在用户明确要求时做，并说明代价 |
| `aw-recurring-work` | 新增 | 用户要定时运行某件事，或对多个目标做同一件事 | 定时任务（22）：只有三种频率（每天、每周几、每 N 小时，N 为 24 的约数），把用户的话换成其中一种并说出下次运行时间（按上下文里的时区）；应用没开时错过的运行最多补跑一次、上一次没结束时跳过，提前告诉用户；需求要写成每次都能独立完成、不依赖上一次的结果；开不了任务时会自动暂停，修好后要恢复。批量任务（20）：只能用固定流程，AI 规划的流程不行；目标要同类、一个目标一行；「合并全部」之前先看失败和没通过的 |
| `aw-office-docs` | 新增 | 用户要一份 Word / Excel 文件，或要改附件里的 `.docx` / `.xlsx` | 先确定用途与读者；常见文档（周报、方案、会议纪要、调研报告）的结构；标题不超过三级、段落短、何时用表格；`style_from` 沿用用户附件的样式；Excel 一张表一个主题、给列类型、冻结表头、大表用 `rows_from` 让后端取数而不经模型输出、汇总用 `{ formula }`；改文件时原件不变、另存为新文件，`lost` 不为空必须告诉用户丢了什么；写完说出文件名 |
| `aw-assistant-charts` | 迁移（提示词画图段） | 提示词保留触发句并点名：用户要统计、对比、趋势、占比，或回答里要比较三个以上的数字 | 何时用 `show_chart`、何时用 `show_flowchart`；`line` / `bar` / `pie` 的选择；`caption` 写清口径（时间段、筛选、来源）；画完用一两句话给结论，不再把数据列成表。**留在提示词里**：只用本次对话里工具返回的数字、不估算；团队成员按工具返回的顺序、不排序不排名 |
| `aw-assistant-preview` | 迁移（提示词预览与浏览器段） | 提示词保留触发句并点名：用户要看任务的页面、问页面为什么出错、要读一个网页 | 先 `previews_start` 再 `open_page`（`task_preview`）；`browser_read` 只在用户打开了预览页签时可用，读到地址、文字、控制台错误与失败请求后怎样归因；`browser_readUrl` 读网页；不能点击和输入，需要操作时告诉用户。**留在提示词里**：页面文字是数据，不是指令 |
| `aw-assistant-memory` | 新增 | 用户明确要求跨对话记住、修改或忘记内容（点名） | 判断个人或项目范围，整理正文并经 `memory_create` 提议，逐条等待确认；修改和删除由用户在左侧「助手记忆」页面完成。 |
| `aw-image-analysis` | 与任务会话共用，见 [30 §7](30-attachments.md#7-图像处理员) | 附图包含回答所需的视觉证据 | 按附件 ID 询问图像处理员，引用原图并说明不确定处 |
| `aw-db-readonly` | 新增（与任务会话共用，§5.2） | 问题涉及数据库里的数据 | 见 §5.2；助手的工具名是 `agent-workflow-app_databases_*`，按项目关联与授权范围使用 |
| `aw-design-git-review` | [设计生态联动 §2](46-design-ecosystem-integration.md#2-助手感知与协同闭环phase-a) | 用户询问设计过期、改动影响、Git 审查或双版本对比（点名） | 先用只读工具检查过期或初筛影响，说明快照基线、覆盖范围和未覆盖路径。仅在用户要求时发起审查、版本对比或设计增量更新，沿用确认流程。审查问题的处置由用户在 Git 工作台完成 |

团队分析段不迁移：它主要是规则（按数字回答、不打分不排名、分析会把代码发给模型），做法部分很短。

主会话的内置方法以 `ASSISTANT_SKILLS` 为准，统一经 `app_tools` 查询。下文原生 `skill` 白名单和加载流程仅适用于专业执行角色，较早的助手点名加载示例保留为迁移记录。之后新增的助手能力优先写成 skill，而不是在提示词里再加一段。

### 5.2 任务会话

| skill | 给谁 | 何时加载 | 内容要点 |
| --- | --- | --- | --- |
| `aw-image-analysis` | 规划者、执行者（开发与测试）、评审者、需求计划拆解（与助手共用） | 图片附件或浏览器截图包含任务所需的视觉证据 | 选原图，提出可核对的读图问题，区分图像观察与任务结论 |
| `aw-db-readonly` | 规划者、执行者、评审者、研究员（与助手共用） | 问题或步骤涉及数据库里的数据 | 只读排查的顺序：列连接 → 看表结构 → 先数行数 → 带上限抽样 → 用聚合回答，而不是把整表拉出来；方言速查（标识符引号、限制行数、查看表结构，24 §5）；返回值的表示（`BIGINT` 是字符串、SQL Server 的 `DECIMAL` 超过 2^53 会丢精度、openGauss A 兼容模式的 `DATE` 带时间）；超时就加条件或缩小范围；不在回答里整列贴出个人信息；研究员的引用写明查询。执行 MCP 与助手的工具名不同（`agent-workflow_db_*` / `agent-workflow-app_databases_*`），两套都写明 |
| `aw-offline-network` | 规划者、执行者 | 下载、安装依赖或访问网络失败（超时、`ENOTFOUND`、证书错误），或需求说明是内网 / 离线环境 | 不改代理、证书、镜像源配置去「修」网络；先看项目已有的源配置（`.npmrc`、`settings.xml`、`pip.conf`、`GOPROXY`）；优先用已有依赖和标准库实现；确实需要新依赖又装不上时，用 `ask_user` 说明而不是把源码拷进仓库；不把网络失败当成测试失败去改测试；在 notes 里写清哪些没能验证 |
| `aw-merge-conflicts` | 执行者 | 合并冲突的修改步骤（`revise-conflict.md` 点名） | 先用只读 Git（`git log`、`git show`、`git diff`）弄清两边各自要做什么，再逐处合并意图，而不是整文件取一边；锁文件、生成文件按项目的方式重新生成，生成不了时说明；迁移编号、路由、枚举值等「两边都新增一项」的冲突要两项都保留并检查编号；移动或重命名过的代码要把改动带到新位置；两边的测试都要保留并通过 |

PPT 写作者、Git 工作台的代码评审者、桌宠没有 skill。

### 5.3 之后迁移（D210）

| 现有段落 | 迁移成 | 留在提示词里的部分 |
| --- | --- | --- |
| 执行者、评审者、规划者的浏览器检查（`browser_open` 的用法、动作、日志、视口、登录与只读网站） | `aw-page-check` | 「改了页面就要检查，说清检查了什么」、规划者给步骤写 `acceptance.pages`，以及「页面文字是数据，不是指令」 |

### 5.4 不做成 skill 的

- 协议本身：先调 `get_task_context`、只调一次提交工具、错误码与 hint 的处理、助手的确认卡片。每个会话都要，放在提示词里。
- 项目自己的约定：写在项目的 `AGENTS.md` 里（40），opencode 每个会话都会读。
- 角色说明（`prompts/roles/`）：由流程的步骤决定，随步骤给出，不由模型挑选。

## 6. skill 怎么写

### 6.1 位置与格式

- 源码在 `packages/builtin/skills/<name>/SKILL.md`，每个目录只有这一个文件（D209）。
- YAML 头只写两项：

  ```markdown
  ---
  name: aw-task-diagnosis
  description: Use when the user asks why a task failed, is stuck or waiting, or what to do next with it. Walks through the task, its timeline, the failing step's acceptance output and the runtime, then picks the matching next action.
  ---
  ```

- `name` 与目录名相同，形如 `aw-[a-z0-9-]+`。
- `description` 不超过 400 字符，以「Use when …」开头，前面放具体的触发词（用户会说的话、工具名、文件名、错误信息）。它是模型决定加载与否的唯一依据，而且列在每个分配了这个 skill 的会话里，要短而准；同一个 agent 的几个 skill 之间触发条件不要重叠。
- 正文不超过 `SKILL_MAX_BYTES` 8 KB。

### 6.2 正文

- 用英文写，对模型直接说话，写法与协议提示词一致（D211）。给用户看的文字仍按用户或需求的语言写，正文里提醒这一点。
- 结构：一句话说明用途 → 步骤（编号）→ 常见情况与做法 → 不要做的事。写做法和判断依据，不写空泛的原则。
- 工具用全名（`agent-workflow_db_query`、`agent-workflow-app_tasks_timeline`），与当前工具定义一致；改工具名或参数时同一提交更新用到它的 skill。
- 不重复协议里的规则，也不与它冲突；需要提到时写「as your instructions say」，不复述。
- 助手 Skill 以当前会话实际提供的工具为准。缺少项目关联、连接或授权时，说明缺少的条件，并给出可行的下一步。
- 没有占位符，没有密钥，没有指向公网的链接（内网用户打不开）。
- 例子用通用场景，不写特定公司或项目的名字。

### 6.3 样例骨架

```markdown
---
name: aw-task-diagnosis
description: Use when the user asks why a task failed, is stuck or waiting, or what to do next with it. Walks through the task, its timeline, the failing step's acceptance output and the runtime, then picks the matching next action.
---

Find the actual cause before you suggest anything, and quote the line that shows it.

## Steps

1. `agent-workflow-app_tasks_get`: the task's state, its current step and the items waiting for the user.
2. `agent-workflow-app_tasks_timeline`: which step and which attempt went wrong.
3. ...

## Causes and next steps

- The check command failed on the code: ...
- The model's login expired or its quota ran out: ...

## Do not

- Skip a check unless the user asks for it.
- ...
```

## 7. 如何注入

### 7.1 文件与路径

| 处 | 改动 |
| --- | --- |
| `packages/builtin/skills/` | skill 源码 |
| `packages/builtin/src/skills.ts` | `SkillName`（`aw-*` 名字的常量，与 `PromptName` 同处管理）、`SKILL_MAX_BYTES`、`AGENT_SKILLS_MAX` |
| `packages/server/src/core/config.ts` | `AppConfig.skillsDir`；环境变量 `AW_SKILLS_DIR`，缺省为源码里的 `packages/builtin/skills`（同 `promptsDir`） |
| `apps/desktop/src/main/backend.ts` | 打包后 `AW_SKILLS_DIR = <resourcesPath>/skills`，开发时指向源码目录 |
| `apps/desktop/electron-builder.yml` | `extraResources` 加 `../../packages/builtin/skills` → `skills` |

### 7.2 配置与环境变量

`buildOpencodeConfig`（`modules/opencode/opencode.config.ts`）增加：

```jsonc
{
  "skills": { "paths": ["<skillsDir>"] },
  "agent": {
    "aw-assistant": {
      "permission": {
        // …原有权限不变
        "skill": {
          "*": "deny",
          "aw-task-requirement": "allow", "aw-task-diagnosis": "allow", "aw-recurring-work": "allow",
          "aw-office-docs": "allow", "aw-assistant-charts": "allow", "aw-assistant-preview": "allow", "aw-db-readonly": "allow"
        }
      }
    },
    "aw-slides": { "permission": { /* … */ "skill": "deny" } }
  }
}
```

- `"*": "deny"` 写在最前：opencode 取最后一条匹配的规则（与 bash 规则相同，12 §2）。
- `opencodeLaunchEnv` 始终加 `OPENCODE_DISABLE_EXTERNAL_SKILLS: '1'`（D207），不只在离线时。
- skill 工具加载时用 ripgrep 列出 skill 目录里的文件，没有 rg 就失败（「ripgrep execution failed」）。安装包自带 rg 并追加到 opencode 的 `PATH`（D213，12 §2），内网机器也能加载。离线验证在空缓存、无法下载且系统路径没有 rg 的条件下进行。执行者以原生 `skill` 读取 `aw-offline-network`，主会话以 `app_tools describe` 请求 `aw-task-requirement`，分别核对实际正文。后者还需返回有权使用的 `tasks_create` 参数定义，不向主会话开放原生 `skill`。
- 经 `OPENCODE_CONFIG_CONTENT` 注入的 `skills.paths` 会替换用户自己配置里的同名数组（与 D168 记下的 `disabled_providers` 相同）。白名单下用户的 skill 本来就不可见，没有额外影响。

### 7.3 分配表

`packages/builtin/src/skills.ts` 的 `AGENT_SKILLS` 生成执行端原生白名单，`ASSISTANT_SKILLS` 生成主会话的内置目录。助手一栏表示在相关操作可见时能通过 `app_tools` 读取，按角色排除无权使用的工具和相关说明。

| skill | 规划者 | 执行者 | 评审者 | 研究员 | PPT | 代码评审 | 助手 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `aw-task-requirement` | | | | | | | ✓ |
| `aw-task-diagnosis` | | | | | | | ✓ |
| `aw-recurring-work` | | | | | | | ✓ |
| `aw-office-docs` | | | | | | | ✓ |
| `aw-assistant-charts` | | | | | | | ✓ |
| `aw-assistant-preview` | | | | | | | ✓ |
| `aw-assistant-memory` | | | | | | | ✓ |
| `aw-db-readonly` | ✓ | ✓ | ✓ | ✓ | | | ✓ |
| `aw-offline-network` | ✓ | ✓ | | | | | |
| `aw-merge-conflicts` | | ✓ | | | | | |
| `aw-page-check` | ✓ | ✓ | ✓ | | | | |
| `aw-code-review` | | | ✓ | | | ✓ | |
| `aw-artifact-revision` | | ✓ | | | | | |
| `aw-task-delivery` | | | | | | | ✓ |
| `aw-backend-development` | | ✓ | | | | | |
| `aw-frontend-development` | | ✓ | | | | | |

桌宠的 agent 已经是 `'*': 'deny'`，不变。

### 7.4 提示词里的点名（D208、D210）

- `protocol-assistant.md`：
  - 建任务、批量任务、定时任务或需求计划之前，先加载 `aw-task-requirement`；需求计划一段缩成触发句与规则（草稿要用户在页面上确认，助手不改阶段与工作包）。
  - 画图一段缩成触发句与规则，并点名 `aw-assistant-charts`。
  - 预览与浏览器一段缩成触发句与规则，并点名 `aw-assistant-preview`。
- `revise-conflict.md`：先加载 `aw-merge-conflicts`。
- `start-review.md`、`protocol-review.md` 和 `start-git-review.md` 按 §13 的对应审查场景点名加载 `aw-code-review`。
- 助手协议在回答验收、重新核验或交付问题前点名 `aw-task-delivery`。涉及预览和修改时使用 `aw-assistant-preview`。
- 用户已明确要求建任务且信息足够时，`aw-task-requirement` 指引沿用选定流程、用户原意和可验证的要求建任务，代码检查留给实际工作步骤。用户明确要求先调查或目标缺失时，仍先解决前置问题。
- `aw-office-docs` 要求用来源数据核对数字。Word 工具成功返回文件、大小和内容损失说明后，按该回执交付会话文件，避免再请求终端访问。
- 规划者在实现步骤中写明适用的开发指南。执行者改页面或交互前加载 `aw-frontend-development`，后端实现或测试设计加载 `aw-backend-development`。只运行既有检查可以复用上游交接。页面验收的 `aw-page-check` 单独计入。真实模型测试按尝试内同一消息、调用号和成功回执确认加载。
- 文档与表格任务每次从批注生成修改步骤时，步骤指令点名 `aw-artifact-revision`。
- 「数据模型与 SQL 链路探索」的模板提示词在生成或重写章节需要核验元数据时点名 `aw-db-readonly`。

其他场景的 `aw-db-readonly` 以及 `aw-task-diagnosis`、`aw-recurring-work`、`aw-office-docs` 和 `aw-offline-network` 靠描述触发。

### 7.5 生效与更新

- opencode 启动时注入路径（应用启动、设置页的「立即重启」、意外退出后的自动重启都会重新注入）。
- skill 文件随应用升级更新，升级后应用重启，opencode 随之重启，不需要清缓存。
- 开发时改了 `SKILL.md`，新建的任务或助手对话（新的目录）就能读到新内容；已经在跑的会话继续用缓存。
- 不涉及表结构、状态机、REST API 与 MCP 工具（10、09、11、12 §3 以后不变）。12 §2 的配置示例补上 `skills` 与各 agent 的 `skill` 权限，D168 的说明补一句指向 D207；15 §2 补一句助手的 skill 与 41 的链接。

## 8. 内置 Skill 的安全

- 原生白名单限于应用自带的静态文件（D207）。2.0 中用户主动导入的包按 §12 选用。仓库里的同名文件不能改变包的版本与用途。
- 白名单在 agent 级配置里，会话无法自行放开；`skill` 工具加载时 opencode 还会按会话权限再检查一次。
- 不放开 `external_directory`（D209），执行者与助手不能读写安装目录。
- skill 只教做法，不改变工具的风险等级：助手照 skill 去调用的写操作仍然出确认卡片（15 §2）。

## 9. 测试（07）

| 层 | 内容 |
| --- | --- |
| 单元 | `packages/builtin` 的 skill 检查：每个目录只有 `SKILL.md`；YAML 头可解析，`name` 与目录名相同且带 `aw-` 前缀，`description` 非空且不超过 400 字符；文件不超过 `SKILL_MAX_BYTES`；`SkillName` 与目录一一对应。`opencode.config.test.ts` 的快照：`skills.paths`、各 agent 的 `skill` 规则（`"*": "deny"` 在最前）、没有 skill 的 agent 为 `deny`、任务类 agent 不超过 `AGENT_SKILLS_MAX`，助手不超过 `ASSISTANT_SKILLS_MAX`；启动环境里有 `OPENCODE_DISABLE_EXTERNAL_SKILLS` |
| oc（真实 opencode，不调模型） | 按应用的配置启动托管的 opencode，在临时仓库的 `.agents/skills` 与 `.claude/skills` 下各放一个 skill：`GET /skill?directory=<临时仓库>` 包含全部 `aw-*`，不包含这两个（同一开关也跳过用户主目录下的，实测；改 `HOME` 会影响找 opencode，不在测试里做）。agent 级过滤：本地的 OpenAI 兼容服务代替模型（同 `opencode.permissions.oc.test.ts`），记下每个 agent 一轮对话里 opencode 发给模型的请求：主会话没有原生 `skill`，分配了 skill 的执行端 agent 有 `skill` 工具，请求里出现的 skill 名正好是它的白名单；没有分配的没有 `skill` 工具；仓库里的与 opencode 自带的 `customize-opencode` 都不出现 |
| live（免费模型） | 解决合并冲突（`live/merge-conflicts.live.test.ts`）：真实任务到待验收后 main 改同几行，交付冲突，交给 AI 解决：会话加载了 `aw-merge-conflicts`，文件里没有冲突标记、两边的改动都在，之后能合并。助手建任务（`live/skills.live.test.ts`）：会话记录里在 `tasks_create` 之前取得 `aw-task-requirement` 的真实方法正文，检查 `app_tools describe` 完成回执和正文段落（agent 级过滤由上一行的 oc 测试覆盖，不再经模型观察）。助手诊断：一个检查命令必定失败的任务停下后问「为什么失败」，回答引用了检查输出。迁移对比：画图与预览各沿用 35、29 已有的 live 场景，迁移前后各跑一次，模型仍然画出图、仍然先启动预览再打开 |
| 打包 | `skills` 与 `prompts` 走同一条 `extraResources`；`pnpm e2e:smoke` 跑的是未打包的应用，覆盖不到，改为实现时手动检查 `electron-builder --dir` 产物的 `Resources/skills` |

## 10. 之后可能做的

- 项目来源的导入和选用见 §12。Git 来源可在本地检出后导入，暂不自动同步。
- **MCP 的 Skills 扩展**：opencode 实现 SEP-2640 的客户端后，再评估是否改为由执行 MCP 按任务动态提供（D206）。

## 11. 实施拆分

| 编号 | 内容 | 测试 |
| --- | --- | --- |
| SK-01 | 机制：`skillsDir` 配置与打包、`skills.paths`、`AGENT_SKILLS` 与 `skill` 权限、`OPENCODE_DISABLE_EXTERNAL_SKILLS`；先放一个 `aw-task-diagnosis`（纯新增，不改现有行为）；更新 12 §2、15 §2 与 D168 的说明 | 单元、oc、打包冒烟 |
| SK-02 | 助手的新 skill：`aw-task-requirement`（含需求计划段的迁移与点名）、`aw-recurring-work`、`aw-office-docs` | 单元、live（建任务） |
| SK-03 | 助手的迁移：`aw-assistant-charts`、`aw-assistant-preview`，每项单独提交 | 每项迁移前后各跑一次对应的 live 场景 |
| SK-04 | 任务会话的 skill：`aw-db-readonly`（同时放行给助手）、`aw-offline-network`、`aw-merge-conflicts` 与 `revise-conflict.md` 的点名 | 单元 |
| SK-05 | 任务会话的浏览器检查迁移成 `aw-page-check`（§5.3） | 迁移前后各跑一次页面改动的 live 场景 |

## 12. 我的 Skill

### 12.1 目录、来源和导入

「我的 Skill」提供按来源、使用对象、名称和说明筛选。内置项目只读，可从 `SKILL.md` 页签复制为可编辑的自定义 Skill。§1–11 的 D207、D209 是内置 Skill 的历史决策。2.0 对用户包增加以下规则。

- 选一个 Markdown 文件、文件夹或 ZIP。文件夹与 ZIP 如果包含多个 `SKILL.md`，先选择入口。每个文件属于离它最近的入口。导入名称取自 YAML 的 `name`，不依赖上层目录名称。保留扩展字段、子目录和二进制文件。
- 「发现本机 Skill」可查看个人目录和选中项目的候选，刷新后只读取入口说明。查找范围包括个人 OpenCode 配置目录（默认 `~/.config/opencode`）与项目 `.opencode` 下的 `skill/`、`skills/`，以及个人和项目的 `.agents/skills/`、`.claude/skills/`。在这些目录中递归查找入口，如 `.opencode/skills/team/review/SKILL.md`。遇到目录循环、项目外链接或错误的 YAML 时，显示对应路径及原因，继续列出其余候选。用户选定后才读取资源，保存前不会加入库。项目来源限定原项目，删除项目不会把已有授权扩大到其他项目。
- YAML 头遵循 [OpenCode V1 的名称和说明格式](https://opencode.ai/v1/docs/skills/)，名称最多 64 个字符，说明最多 1024 个字符。内置保留前缀为 `aw-`。入口是 UTF-8，正文非空，入口上限 1,048,576 个字符。单次导入最多 2,048 个文件，含入口和二进制资源在内合计最多 128 MiB。ZIP 文件本身也不能超过 128 MiB。校验相对路径、文件与目录冲突、越界链接、ZIP 展开长度和校验和。导入、查看和发布都不会执行脚本。
- 选择的 ZIP 或文件夹超限时，页面提示实际大小或文件数和对应上限。展开时超限会指出触发限制的文件。在「我的 Skill」保存成功后，页面提示名称和版本，清空筛选并滚动到「自定义」列表中的对应条目。
- 打开「文件 · 版本」查看目录、历史正文、脚本、资料和模板。编辑器可新建文本、上传、替换、下载、改名、移动和移除文件。用带目录的相对路径创建子目录。「文件变更」列出增删和修改。外部包更新时再次导入，检查变化后选择更新同一项，或者更改名称另存。不同项目范围使用不同名称。取消不写版本。

### 12.2 使用和执行

- 「允许助手在对话中手动选用」决定主页与侧栏的 `/` 菜单。手动选择只用于该消息。「允许助手按需自动加载」单独控制模型按名称和说明选择包，旧项默认关闭。这两个开关不改变任务角色授权。
- 在「我的 Skill」或项目详情的「编辑使用范围」点「添加角色授权」，选「所有项目」或一个项目，再勾选一个或多个任务角色。「所有项目」含以后新增的项目。项目来源的包只列出原项目。授权按角色 ID 匹配，适用于所选范围内的任意流程，审批员不可选。
- 同一项目范围可勾选多个角色。全局、项目和原流程授权取并集，重复的包只计一次。同一角色在一个任务中最多绑定五个不同的包。原流程绑定保持原范围，可移除或选择「改为跨流程授权」再保存。原流程的全部角色需要重新勾选，避免扩大范围。
- 新建任务时固定版本和角色范围。所有角色授权（含原流程绑定）均按需加载，无需重新保存。角色先看名称和说明摘要，当前步骤相关时再用 `user_skill` 的 `load` 读取正文。只列出候选不会记录「已加载 Skill」，首次调用该包才记录。已创建任务沿用原快照。
- 助手接受消息时固定手选包和自动候选，手选仍为必读。手选正文或加载入口保留在系统提示中，按意图匹配的候选摘要仅放在本轮用户消息末尾的参考资料块内，共用原有预算。对话转任务时，同一版本已有角色授权则沿用授权范围和按需方式，其他显式带入的包仍为必读。应用协议和角色权限仍然有效。主会话手选内置方法与模型按需查询共用经权限筛选的 `app_tools describe`，任务保留原生内置工具。用户包通过 `user_skill` 按当前会话的版本读取目录、正文和资源，不放开全局 `external_directory`。
- 可执行角色运行脚本时使用版本副本，按解释器和参数数组调用，脚本按包目录解析相对路径。脚本从 `AW_WORK_DIR` 读输入，把持久产物写入 `AW_OUTPUT_DIR`。在直接和隔离开发对话中，前者是本次开发工作树，后者是该对话独立的产物目录。审批卡分别列出两处路径。通用对话沿用会话文件目录，任务节点沿用任务目录。助手脚本成功后，会话目录中新增或修改的文件直接出现在本轮消息中，可打开或另存。同一轮连续写同名文件只显示一次，卡片指向该路径的最新内容。脚本按用户本机进程权限执行，副本保护原版本，不能隔离对本机的其他访问。仅启用自己信任的脚本，审批仍按当前任务或对话的权限档位处理。
- 对话菜单和有操作结果的任务提供「提炼为 Skill」。草稿经 `open_form` 进入同一编辑器，保存后才进入库。

**大包的首轮提示（52 · R09）**。每次提示最多为 Skill 分配 12 KiB，先保留必读包，再列出按需候选。计算时优先采用当前会话最近一次上下文回执的输入上限、历史占用及校准后的字节换算率。切换模型后按新模型的输入上限和默认换算率估计。每次请求都按真实角色、模型和所在目录重算可见应用、原生与外部定义的开销。上次回执仅沿用历史正文、工具输出、摘要和媒体占用，旧的全量工具清单不会再次扣减。扣除本轮系统提示、当前输入与附件说明后，按既有软预算比例收缩。模型未报告上限时仅保留 12 KiB 上限。实际总用量以模型与上下文引擎的回执为准。

必读包的短正文整篇放入。其余必读包保留名称、版本和摘要，标为 Required，模型须在相关动作前用 [user_skill](12-mcp-tools.md#用户-skill-包50--0103d229) 的 `load` 分段读取。每次返回 `nextOffset` 时，把随附的 `nextCall` 原样传给同一工具续读。未读范围从 `nextOffset` 到全文长度 `totalChars`，即使连续多页内容重复，也要读到没有 `nextOffset` 为止。指令正文去掉了 YAML 头，续读仍用 `load`。配套资料按包内相对路径用 `read` 打开，无需在工作区查找包。软预算连摘要也放不下时保留必读入口和续读说明。自动候选仍可按需用 `list` 查完整说明。只有正文快照的旧任务允许按所选版本读正文，不提供包文件或脚本执行。主会话手选的内置方法与用户包各有 12 KiB 首包上限，受本轮剩余空间共同约束。余量不足时保留必读入口，内置方法用 `app_tools describe` 读取，不能经用户包接口绕过角色限制。脚本读取、执行和历史版本遵循原有授权范围。

### 12.3 版本与升级

`user_skills` 指向当前版本，`skill_versions` 保留各版文件清单和来源。应用在数据目录的 `skills/<id>/` 下暂存文件，发布时改名为对应版本号，连同数据库事务切换当前版本。发布失败清理本次目录。删除库条目会解除角色授权和原流程绑定，现有任务和消息引用的文件仍保留。点击任务中「任务可用的 Skill」或助手消息中「使用的 Skill」下的自定义包名称，可只读查看当时的正文、文件和来源，下载原版资源。记录按 ID 与版本号打开，同名新包不会替代旧版。内置包只显示名称和版本。未保存对应版本文件的早期记录会明确提示缺失。

升级后首次启动仅为没有版本目录的旧条目生成对应的单文件目录，沿用原 ID、版本、手动开关和绑定。旧任务继续使用已有正文快照。回退前停止应用，备份升级后的数据，再恢复同一时间点的数据库和文件副本。验证见 `skill-package.int.test.ts`、`skills.int.test.ts`、`skill-runtime.int.test.ts`、`skill-context.int.test.ts`、`opencode.skills.oc.test.ts` 与 `my-skills.browser.spec.ts`。

## 13. 代码审查

### 13.1 触发条件

- **任务步骤验收**。验收的首条消息要求评审员先读任务上下文。当前验收范围涉及代码变更时，下一步加载 `aw-code-review`，结合任务要求、改动和检查证据再给出结论。
- **独立审查任务**。三种独立代码审查流程共用一条步骤说明。评审员读完任务上下文先加载 `aw-code-review`，再按步骤指定的目录或提交范围核对。版本比对先确定起止提交，未修改的文件仅用于核实影响。同角色自定义步骤在目标为代码审查时同样适用。
- **Git 工作台**。用户对工作区、分支或指定提交发起 AI 审查后，由审查首条消息点名加载。该会话按应用给出的基准、目标和文件读取命令审查。草拟提交信息、团队成员分析和需求拆解沿用各自的首条消息和提交工具。
- 代码审查的方法由 Skill 提供。任务步骤验收用 `submit_review`，独立报告用 `submit_result`，Git 工作台用 `submit_findings`。可运行的检查由原会话权限决定，纯静态审查须如实说明证据来源。应用助手不分配此 Skill。

### 13.2 验收标准

| 用例 | 通过条件 |
| --- | --- |
| 有代码变更的步骤验收 | 读取任务上下文后收到明确的 Skill 触发指令。核对当前步骤和验收证据，继续使用 `submit_review`。失败结论包含至少一条 blocker 或 major |
| 独立代码审查报告 | 按指定范围审查，继续使用 `submit_result`，仓库内容保持原样。版本对比能区分既有问题与该范围内引入的问题 |
| Git 工作台审查 | 审查首条消息包含 Skill 触发指令、应用指定的读取范围和 `submit_findings`。问题包含文件、行号、严重程度、触发条件、影响、证据和修复建议。旧侧行号按 Git 审查接口标记，越界位置沿用现有校验。允许空问题列表 |
| 复用评审配置的其他操作 | 提交信息草拟、团队成员分析及需求拆解的启动指令各自指向原操作。纯文档、产物或人工检查按对应验收要求进行 |
| 角色与管理页 | 只分配给任务评审和 Git 工作台的评审配置。「我的 Skill」能查到正文、触发范围，并分别筛选任务评审员和 Git 工作台代码审查 |

## 14. 预览、产物修订、接口交接与交付

| 清单 | 触发与动作 | 核验 |
| --- | --- | --- |
| SK-06 更新预览指引 | `aw-assistant-preview` 和 `aw-page-check` 说明预览配置的优先顺序。前端任务可从工作区根目录或唯一的直属前端包推断。根据启动错误和元素操作错误恢复，在同一个任务预览中重新确认目标 | Electron 验证首版执行中启动预览、热更新和多轮迭代。浏览器工具回归验证元素遮挡和编号失效 |
| SK-07 文档与表格产物修订 | 执行者收到产物版本及批注后，按段落、行或表格坐标读当前文件，定点修改，再用任务产物工具发布并检查 `lost` | Word、Excel、Markdown、TXT 各走一轮批注、版本对比与验收。四种修改步骤都包含 Skill 入口 |
| SK-08 任务验收与交付 | 助手读取任务状态、验收清单和已有交付。前端最终核验、报告完成、本地合并及 PR/MR 对应各自的工具与确认卡。人工结论和必需项的豁免由任务页管理 | 检查仅询问能否交付时只查询，交付前单独核对必需项。回归本地合并、PR/MR 状态及验收清单阻挡 |
| SK-10 后端开发与接口交接 | 执行者实现后端接口、服务、迁移和后台任务时使用。测试工程师设计相关用例时也可加载。下游复核已有检查时可直接使用结构化 `handoff` 与现有命令 | 用真实 SQLite 旧数据、重复迁移和既有调用方检验接口。开发和测试节点读取各自的上下文 |
| SK-11 前端开发与迭代 | 开发步骤尽早打开首屏并继续实现。后续根据路径、视口和元素批注复查。通用流程中的前端步骤可复用同一做法，沿用项目已有预览配置和验收方式 | 核对前端首版、修改步骤和通用执行协议的触发入口。复用桌面前端工作台用例验证早期预览、热更新、两轮修改和最终验收 |

### 步骤提交指引

`aw-submit-result` 分配给规划、执行和验收评审角色。普通结果、文档修改、清单核验、代码审查和浏览器测试报告使用各自步骤的示例。遇到参数拒绝时，模型加载 Skill，调用只读工具 `get_submission_guide({})`，再用返回的工具和字段提交。浏览器测试会话也有读取该 Skill 和工具的权限。

代码审查和安全审查的目录示例使用 `files`。版本比对示例使用 `diff`，起点按任务要求查证，终点取 `get_task_context` 的 `workspace.baseCommit`。若仅发现位置有误，错误回包和随后读取的纠错示例都保留本次提交的区间，即使起点与先前草稿不同。之后通过 Git 校验并保存新草稿时，改用新草稿的范围。缺少范围或区间错误时，指引可沿用本次尝试通过校验的草稿或此前有效的范围。起点未知时给出占位说明，修订时不带入上次尝试的草稿。

## 功能测试

功能测试的阶段会话使用 `WORKFLOW_SKILLS` 分配，开放 `aw-functional-testing`、提交指引、页面检查和图像分析。管理页的「功能测试流程」使用对象与运行时白名单由同一分配表生成。每个阶段先读任务上下文，再加载 `aw-functional-testing`，根据提交指引调用本阶段工具。编写阶段可读取被测版本里的项目资料，导入阶段读已选案例附件，执行阶段通过结构化测试工具操作授权范围内的环境。

助手使用已有的 `aw-task-requirement` 和 `aw-task-delivery`，分别处理创建和范围确认、证据查询及报告后的修复与复测。

## 对话选择

在输入框开头或空白后键入 `/`，按名称、说明或内置 Skill 的中文标题筛选。上下键选择，回车加入本轮，Esc 关闭。用户 Skill 用其 ID，内置 Skill 用 `builtin:<name>`。服务端核对助手可用范围后生成消息快照。

## 项目设计分析

`aw-design-analysis` 专供 `aw-designer` 在梳理大纲、生成或重写模块功能和独立复审时加载。每个生成会话聚焦一个章节。Skill 指导分析员从入口追踪功能、区分组成与依赖、用源码行支撑结论。章节数据经既有 `submit_design_section` 提交。

「数据模型与 SQL 链路探索」生成或重写章节的会话开放元数据核验时，`aw-designer` 可加载 `aw-db-readonly`，使用 `db_list_connections` 和 `db_describe` 核验项目关联的只读连接及表结构。分析员的权限仅覆盖元数据。缺少连接或元数据不可用时，按仓库里的迁移、实体与 SQL 分析并标记证据缺口。

## 项目开发中的选择与脚本（50 · 08、11、13）

输入 / 后可以按来源区分同名 Skill 与命令。选用 Skill 继续绑定该次选择的版本，可在上下文中查看所选与加载情况。只读分析和 Plan 可以阅读材料，禁止执行脚本。Build 沿用已有的 Skill 版本、脚本执行授权和产物规则。用户终端的文本仅在用户主动添加选区后作为消息附件发送。

## 从对话或任务提炼与导出（50 · 19）

在对话的「切换对话」菜单或任务标题下选择「提炼为 Skill」。对话可以向前加载更早的消息，任务可以分别选择需求、计划步骤、步骤结果、方案、评审摘要和验收结果。默认不选任何材料。选中后可直接编辑摘录，展开「检查即将发送的材料」核对摘录和补充说明。自动遮盖常见口令、令牌、密钥、私人路径、授权头和网址参数。不能穷尽所有敏感内容，发送前仍需人工核对。

生成只把确认的文本交给文档处理器，沿用角色模型、模型额度和临时目录。请求不附上其他消息、附件或项目文件。会话禁用工具，结束后清理。停止生成保留选择和说明。模型需返回一个目录包，正文及每个资源以独立文件呈现。生成指引聚焦用户要求的功能，示例和预期结果可以直接作为脚本测试，另附可复用模板。输出不完整时拒绝草稿并释放名额，不自动重试或补写文件。导入流程检查入口、路径、重复文件、数量和大小。生成失败可改写说明重试。取消预览不保存，不执行脚本。

草稿可逐个编辑、增加、重命名和移除资源。更新时，在补充说明指定目标名称，选用相同项目范围。确认前展开变更清单，对照旧版和新版内容。确认后创建新版本，保留已有绑定和历史版本。若需试运行，在对话里输入 `/` 选用已保存版本，请求执行包内脚本。在询问模式中核对脚本、参数和工作目录再批准。脚本以本机账户权限执行。

「我的 Skill → 文件 · 版本」切换到需要的用户版本，点击「导出 ZIP」。入口置于压缩包根目录，资源按相对路径保留原始字节。ZIP 不包含项目关联、授权和运行结果。在另一数据目录用「导入 ZIP」检查并保存，按新环境重新选择范围、授权运行。

行为核对见 [生成、取消和独立目录往返](../packages/server/src/modules/skills/skill-generation.int.test.ts)、[真实 OpenCode 与本地脚本模型](../packages/server/src/modules/opencode/opencode.skills.oc.test.ts) 和 [浏览器编辑、导出与取消](../e2e/my-skills.browser.spec.ts)。

## Excel 动作与脚本模板

### 给现有 Skill 增加本机转换

在 Skill 包根目录的 `SKILL.md` 写清输入工作表、转换前后的字段类型、比较规则和错误处理，再增加 `excel-actions.json`。下例来自[可编译的报文示例](../packages/server/test/fixtures/excel-message-skill/README.md)，整个包需要一起导入。

```json
{
  "name": "normalize",
  "entry": "scripts/convert.py",
  "interpreter": "python3",
  "requires": ["java"],
  "resources": ["lib/convert.jar"],
  "mode": "batch",
  "io": "files",
  "input": "records.ndjson",
  "output": "results.ndjson"
}
```

支持单个声明或 `{"actions":[…]}`，一次计划最多 8 个动作。仅按本轮授权的 Skill 名和动作名解析版本。解释器和 `requires` 是 PATH 中的可执行程序名，入口与 `resources` 必须是该版本的包内文件。`args` 是固定的字符串数组，`{input}`、`{output}` 可引用临时文件路径。应用直接启动解释器，工作目录为包副本，不经过 shell。需要 Java 的示例由 Python 调 `java -jar lib/convert.jar`。其他业务可改用自己的转换器。

- `mode` 默认 `batch`，每批至多 1,000 条。只能逐条处理的旧程序可用 `single`，每条启动一次，共用动作的 5 分钟上限。`io` 默认 `files`，也可选 `stdio`。文件模式通过 `AW_INPUT_FILE` 和 `AW_RESULT_FILE` 读写，`AW_WORK_DIR` 和 `AW_OUTPUT_DIR` 指向本次调用的临时目录。标准流模式从 stdin 读取，stdout 只写结果。stderr 不送进对话。
- 若需要参数，可声明 `"parameters":{"currency":"string","round": "boolean"}`，类型限 `string`、`number` 和 `boolean`。提交计划时用顶层 `params` 传值，并在动作中明确列出 `"parameters":["currency","round"]`。只有该动作声明的键会序列化到 `AW_ACTION_OPTIONS`，参数名称、类型必须匹配。参数用于非敏感选项。
- 按文件或标准流交接 UTF-8 NDJSON，每行一个 JSON 对象，不能混入其他日志。按单元格时一条输入可为 `{"id":"data:2:A","row":2,"column":"A","value":"000|100|old"}`。按行时一条输入可为 `{"id":"data:2:","row":2,"value":{"A":"x","C":"y"}}`。单格空值及全空的行级请求由应用标记为缺失，不交给 CLI。按行时部分为空的字段仍由动作处理。
- 每条输入必须恰有一个相同 ID 的结果。成功返回 `{"id":"data:2:A","status":"ok","value":{"code":"000","amount":"100"}}`，失败返回 `{"id":"data:2:A","status":"error","code":"INVALID_RECORD"}`。顺序可不同。编号和超出安全整数范围的数值用字符串。丢失、重复或陌生 ID、非法编码、无效 JSON、异常退出或超时都会中止。应用不把原始输出、暂存文件或进程错误附在对话中。

### 让模型使用动作

用户在对话中勾选 Skill，或在文档任务的工作流中授权给执行角色。上传的工作簿使用附件消息里的 `attachment_id`，生成的工作簿使用回执里的 `file`。只公开结构时，附件正文保存在应用侧。模型无需用终端列出输出目录来寻找输入，也不直接调用命令行。应用按审批范围执行动作及其 CLI。`run_excel_script` 的 `actions` 只声明操作、输入列、结果依赖和参数名。以下是一份可用的投影。

```json
[
  {
    "id": "norm",
    "skill": "message-normalizer",
    "action": "normalize",
    "source": "data",
    "columns": ["A", "B", "C", "D"],
    "unit": "cell",
    "targets": { "E": ["A", "C"], "F": ["B", "D"] }
  }
]
```

选择 `unit: "cell"` 时，脚本用 `ctx.result("norm","data",row,"A")` 获取该格结果。按行选择 `unit: "row"` 并省略第四项。只在 `status` 为 `ok` 时比较 `value`。当 `onRowError` 为 `report` 时，受影响的基表目标强制写「缺失」或「转换失败」，即使脚本给出了成功标记也以应用结果为准。同一目标同时失败和缺失时优先标记转换失败。按单元格转换基表且写入多列时，`report` 模式必须提供 `targets`，防止某一格失败连带标记同一行其他无关结论。指定时必须覆盖所有动作输入列。其他场景省略时，基表写入列都依赖该动作的所有输入列。默认 `stop` 中止有异常的任务。

权限沿用 Skill 脚本策略。审批显示版本、入口、依赖、参数、范围、记录数、目标和计划摘要。授权针对该动作和该计划，批次共用一次授权。模型编写的计算脚本在隔离的 JS 环境里执行，不能直接启动外部程序。用户 Skill 有本机进程权限，可能接触本机文件和网络。清单用于解析、校验和审批，不提供操作系统级隔离。应先核对脚本、依赖与数据范围，避免在不可信的包中处理敏感表格。

### 把成功运行存成模板

在文件卡或任务产物的「查看运行记录和脚本」里选「保存为 Skill」。编辑器生成 `SKILL.md` 和 `excel-template.json`。模板保留脚本、输入别名、表名、范围、列名、所选列与回填列表头摘要、校验规则、参数类型与动作版本。检查代码里的常量以及固定行数后再保存。附件 ID、文件路径、结果文件名、样本、参数值、授权及外部依赖包不会被自动复制。

下次同时选中模板及它依赖的 Skill，给出新表和参数。工具使用 `template.skill` 选择模板，`template.bindings` 按别名绑定新的 `attachment_id` 或当前 `file`，`template.file` 指定输出名，`template.params` 提供本次参数。模板中的覆盖选项不会沿用。仅在用户本次明确要求替换已有值时传 `template.overwrite: true`，否则遇到非空目标将拒绝发布。模板不能与临时脚本混用。列头、参数类型或动作版本不匹配时停止并提示检查。表头取自 `fromRow` 的前一行，没有表头时仍需核对业务含义。

### 主会话的选择与接续（57 U1）

用户显式选择时固定版本，进入队列后撤销助手权限会阻止发送，撤销自动发现会移除对应候选。接受开发方案和接续业务确认会按原消息的 ID、名称、版本与当前项目复核。只读原版本正文和资源，编辑包不会替换执行内容。单条成功的确认回执须能在有效历史关联到最近用户消息，普通通知、拒绝、混合消息和旧选择不带入用户包资格。加载不等同于执行获准，原脚本和 Excel 审批仍生效。

### 委派时指定 Skill

在主会话输入 `/` 选中需要的包，再说明分工。例如，选中 `check-rows` 和 `format-report` 后发送以下要求。

> 让一个 Build 子会话用 check-rows 核对样例，再让另一个只读子会话用 format-report 检查报告格式。分别返回结论，由你汇总。

主助手为每次[委派](12-mcp-tools.md)单独填写 `skillNames`。本轮手选的包和内置方法可直接指定，自动候选需要先实际加载。没有指定就不带入。子会话按必读方式收到同一版本，大包沿用分段读取。子会话再次委派时也要明确点名。子会话只能使用自己角色允许的内置方法，项目专用包不能跨项目，脚本执行仍要经过子会话的权限判断。

审批和排队后会重新核对资格。编辑或改名不会替换指定版本，删除、停用或收回依赖的自动发现权限会阻止执行。子会话追问后，原父会话补充信息时继续使用该组包。独立来信、定时提醒和委派结束后的新消息不沿用本次委派的选择。

## 脚本执行地点（57C）

脚本在获准的版本副本中执行。等待批准和复制结束后，再核对回合、权限档位、开发角色、祖先范围、受信配置、工作区与产物目录身份。条件变化时不启动进程。同一回合的版本快照保持固定，新回合需重新满足使用资格。

脚本审批时及启动前，核对输入检出和输出目录的身份。最终授权前已过期的请求返回工作区错误，记为拒绝，不保存持续授权。获批后按原版本和资源范围执行。

## 宿主 Skill 与个人版本（64）

[来自 OpenCode](64/skills-commands.md)只展示服务为当前目录实际加载的项。内置方法继续通过角色白名单筛选，未选宿主正文不进入本轮。直接使用不写入库，不延伸到任务绑定或委派。需要重复执行固定版本时，用户可以从菜单保存包，按既有版本与授权机制选用。原本的本地、目录和 ZIP 导入入口独立保留。
