# 58 · 个人工作台：记录、活动聚合与日报周报

**Agent Workflow 个人工作台详细设计 · 评审稿**　｜　基线 v2.0.14 + [57 统一主 Agent](57-unified-main-agent.md)　｜　2026-12-25

> 每天打开一张干净的纸：自动汇集你在 AW 里的真实工作轨迹，随手记下待办、沟通与排查结论；需要整理日报、周报或定制模板时，让主 Agent 按需取证并生成可核实的草稿，绝不静默覆盖手写正文。

[V2 极简交互原型](design/personal-workbench/index.html) ｜ [57 · 统一主 Agent](57-unified-main-agent.md) ｜ [57A · 运行时与协议](design/unified-main-agent/runtime.md) ｜ [57D · 工具策略清单](design/unified-main-agent/tool-scopes.md) ｜ [22 · 定时任务](22-scheduled-tasks.md)

---

## 1. 定位、原则与边界

### 1.1 产品定位

个人工作台是面向**研发日常**的**跨项目、按时间轴组织、AI 原生按需可查可写**的工作空间。它填补 AW 已有“按项目 / 按任务 / 按会话”视角之外缺失的“**按天 / 按周的人的视角**”。

**做什么**：
- 每日待办、昨日未完成顺延、纯净 Markdown 工作志与专题笔记；
- 自动聚合跨项目真实工作活动（任务交付、本人 Git 提交、审查报告、知识问答、PPT/Office 产物）；
- 基于真实证据的一键日报 / 周报草稿生成、可配置模板（支持自然语言让主 Agent 定制）与可选定时草拟；
- 方案 A：**SQLite 作真源 + 一键导出标准 Markdown 目录**（零数据锁定）。

**不做什么**：
- 不做 Notion 式块级编辑器、双链图谱、看板或甘特图；
- 不做独立于 AW 的通用个人知识库 / 同步云盘；
- 不默认把日记、待办或笔记塞进每次对话的 System Prompt。

### 1.2 五条设计原则

1. **默认简单，按需深入**（[01 §2](01-product.md)）：采用 V2 极简交互，主界面克制留白，次要操作收拢进 `···` 菜单、悬停呈现与 `/` 快捷命令。
2. **程序取证 + Agent 归纳**：事实数据由服务端确定性聚合，去重归类与表达由主 Agent 完成；每份报告附带可核实的 `evidence[]` 快照，严禁编造。
3. **绝不静默覆盖用户原文**：AI 整理日报、周报、拆分纪要一律写入独立草稿或显式追加区块，由用户决定是否采纳、定稿或同步明日待办。
4. **顺着 `57` 走动态按需加载**：首轮 **0 个直连工具**、**0 字节工作台正文注入**，仅在能力目录新增 2 条短说明，经 `app_tools` / `app_call` 按需载入与执行。
5. **SQLite 真源 + Markdown 自由导出**：保证事务一致性、任务/会话强关联与 FTS5 检索可靠性，同时提供带 YAML frontmatter 的标准 Markdown 目录导出。

### 1.3 与现有模块的边界

| 现有模块 | 定位与职责 | 与个人工作台的关系 |
| --- | --- | --- |
| 助手记忆（[assistant.memory.ts](../packages/server/src/modules/assistant/assistant.memory.ts)） | 极精简长期偏好与经验，每轮自动注入上下文 | 工作台存完整工作记录，**不自动注入上下文**；支持把某篇笔记一键「提炼为助手记忆」候选 |
| 需要你处理（Inbox） | AI 执行中阻塞等你处理的请求（提问 / 权限 / 失败 / 待合并） | 个人待办是**人规划与跟进的事**，两者独立，互不混入徽标计数 |
| 知识问答（[18](18-knowledge.md)） | 单项目只读带引用调研 | 问答结论可沉淀为专题笔记；专题笔记可作为跨项目背景供主 Agent 按需检索 |
| 需求计划（[34](34-initiatives.md)） | 大需求多阶段拆解与工作包引擎 | 个人待办长大后可一键发起主会话或转为正式任务，并反向回挂 `taskId` / `conversationId` |
| 项目定时任务（[22](22-scheduled-tasks.md)） | 单项目固定开发流程定时运行 | 个人工作台定时草拟仅针对**跨项目日报/周报草稿**，复用 `createScheduleTimer` 与时区计算，但不创建开发任务 |

---

## 2. 用户旅程与核心场景

| 时段 / 场景 | 用户操作 | 系统与主 Agent 行为 |
| --- | --- | --- |
| **晨间启动** | 打开「今日」页 | 展示当天日期、剩余待办与自动活动计数；若有昨日未完成待办，顶部出现柔和一行提示，一键顺延到今天或忽略 |
| **日常工作** | 在任意页面按 `⌘⇧N` 随手记；在工作志输入 `/` 插入小节；点待办行尾 `···` | 随手记不打断当前页面直接写入待办 / 工作志 / 笔记；`/` 弹出极简浮层插入会议纪要、排查线索或风险小节；待办可一键交给主 Agent 或转为正式任务 |
| **活动追踪** | 查看右侧细时间线 | 零手抄自动列出当天跨项目真实提交、任务、审查、会话与 PPT 产物；悬停可「引用」进工作志或「排除」不纳入日报依据 |
| **收工写日报** | 点顶栏「整理日报」 | 服务端显式预载 `workbench-reports` 指南，汇总当天活动与工作志生成独立「AI 草稿卡」；支持切换模板重排、勾选同步明日待办、复制发群或保存为日报 |
| **周末出周报** | 切到「报告」点「整理周报」 | 聚合本周区间全部真实证据，按项目/业务主题去重归类；依据来源默认折叠成一行淡灰文字可核实；可复制发群纯文本、导出 Word 或做成 PPT |
| **自然语言改模板** | 在主 Agent 或「模板与定时」输入偏好 | 例如 *“建一个发大群的精简周报模板，加下周风险预警，去掉 commit 细节”*；主 Agent 调 `workbench_upsertTemplate` 经确认卡落库，报告页模板下拉立即可选 |
| **跨会话召回** | 在任意项目对话问 *“上周账务回调超时排查结论是什么？”* | 主 Agent 经 `app_tools` 按需发现 `workbench-daily`，调 `workbench_search`（FTS5）返回原文引用与笔记直达卡片 |

---

## 3. 数据模型与 SQLite 存储（方案 A）

遵守 [10 · 数据模型](10-data-model.md) 与 [database.ts](../packages/server/src/core/db/database.ts) 规范：SQLite WAL + `PRAGMA foreign_keys = ON`，新增迁移统一放在项目既有 migrations 目录，时间字段统一用 epoch 毫秒整数，布尔字段用 `INTEGER (0 | 1)`。

### 3.1 五张核心业务表

#### `workbench_journals`（每日工作志）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `date` | TEXT | PRIMARY KEY | 本机时区自然日 `YYYY-MM-DD` |
| `content` | TEXT | NOT NULL DEFAULT `''` | 用户手写 Markdown 正文 |
| `excluded_activity_keys_json` | TEXT | NOT NULL DEFAULT `'[]'` | 该日用户排除不纳入日报依据的活动键列表 |
| `updated_at` | INTEGER | NOT NULL | 最近更新时间 |

> 自动活动流不单独落冗余表，读取今日页或执行聚合时直接从现有业务表与 Git 元信息实时拼装，避免双写不同步；仅在报告生成/定稿时将引用快照写入 `workbench_reports.evidence_json`。

#### `workbench_todos`（个人待办）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID |
| `date` | TEXT | NOT NULL | 归属日期 `YYYY-MM-DD`（顺延时更新为新日期） |
| `title` | TEXT | NOT NULL | 待办标题 |
| `note` | TEXT | NOT NULL DEFAULT `''` | 可选补充说明 |
| `status` | TEXT | NOT NULL DEFAULT `'todo'` | `todo \| doing \| done \| snoozed` |
| `priority` | TEXT | NOT NULL DEFAULT `'normal'` | `low \| normal \| high` |
| `project_id` | TEXT | NULL → `projects.id` ON DELETE SET NULL | 可选关联项目 |
| `linked_task_id` | TEXT | NULL → `tasks.id` ON DELETE SET NULL | 由该待办创建的正式任务 |
| `linked_conversation_id` | TEXT | NULL → `assistant_conversations.id` ON DELETE SET NULL | 关联的主会话 |
| `source_label` | TEXT | NULL | 来源标签（如「随手记」「昨日顺延」「日报明日计划」「纪要拆解」） |
| `completed_at` | INTEGER | NULL | 完成时间 |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

索引：`(date, status)`、`(project_id)`、`(updated_at)`。

#### `workbench_notes`（专题笔记）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID |
| `title` | TEXT | NOT NULL | 笔记标题 |
| `content` | TEXT | NOT NULL DEFAULT `''` | Markdown 正文 |
| `tags_json` | TEXT | NOT NULL DEFAULT `'[]'` | 字符串数组 |
| `project_id` | TEXT | NULL → `projects.id` ON DELETE SET NULL | 可选关联项目 |
| `pinned` | INTEGER | NOT NULL DEFAULT 0 | `0 \| 1` 置顶标记 |
| `source_type` | TEXT | NOT NULL DEFAULT `'manual'` | `manual \| capture \| agent \| knowledge \| meeting` |
| `source_id` | TEXT | NULL | 来源会话 / 知识问答 / 报告 ID（删除来源不级联删除笔记） |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

索引：`(pinned, updated_at)`、`(project_id)`。

#### `workbench_templates`（日报 / 周报模板）

内置模板定义在 `packages/builtin`（只读、随版本发布、一处定义）；本表仅存放**用户自定义模板**与**默认模板覆盖记录**，读取接口合并返回两者。

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID（自定义） |
| `name` | TEXT | NOT NULL | 模板名称 |
| `kind` | TEXT | NOT NULL | `daily \| weekly` |
| `sections_json` | TEXT | NOT NULL | 章节标题数组（至少 1 项） |
| `prompt` | TEXT | NOT NULL DEFAULT `''` | 语气、粒度、过滤规则偏好说明 |
| `is_default` | INTEGER | NOT NULL DEFAULT 0 | 同 `kind` 下最多一条为 `1`（事务内互斥切换） |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

> 若用户将某个**内置模板**设为默认，可在 `settings` 键 `workbench.defaultDailyTemplateId` / `workbench.defaultWeeklyTemplateId` 中保存选中 ID（一处定义默认解析逻辑，避免为了记默认项而向 `workbench_templates` 复制内置模板行）。

#### `workbench_reports`（日报 / 周报 / 自定义复盘）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID |
| `kind` | TEXT | NOT NULL | `daily \| weekly \| custom` |
| `period_start` | TEXT | NOT NULL | 起始日期 `YYYY-MM-DD` |
| `period_end` | TEXT | NOT NULL | 结束日期 `YYYY-MM-DD` |
| `title` | TEXT | NOT NULL | 报告标题 |
| `template_id` | TEXT | NOT NULL | 生成时使用的模板 ID |
| `template_name` | TEXT | NOT NULL | 模板名快照（防止后续改名/删除导致历史失真） |
| `status` | TEXT | NOT NULL DEFAULT `'draft'` | `draft \| finalized` |
| `content` | TEXT | NOT NULL | Markdown 正文 |
| `evidence_json` | TEXT | NOT NULL DEFAULT `'[]'` | 结构化依据快照 `WorkbenchEvidenceItem[]` |
| `tomorrow_suggestions_json` | TEXT | NOT NULL DEFAULT `'[]'` | 日报附带的明日待办建议（用户勾选后才落入 `workbench_todos`） |
| `source_conversation_id` | TEXT | NULL → `assistant_conversations.id` ON DELETE SET NULL | 生成该草稿的会话 ID |
| `trigger` | TEXT | NOT NULL | `manual \| agent \| schedule` |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

索引：`(kind, period_start, period_end)`、`(status, updated_at)`。

### 3.2 定时整理偏好（默认关闭）

在 `shared/constants/settings.ts` 新增 2 组轻量设置项（默认均 `enabled: false`）：

- `workbench.scheduleDaily`：`{ enabled: false, time: '18:30', templateId: 'builtin-daily-standard', weekdays: [1, 2, 3, 4, 5] }`
- `workbench.scheduleWeekly`：`{ enabled: false, time: '17:00', templateId: 'builtin-weekly-tech', weekdays: [5] }`

### 3.3 FTS5 统一全文检索

复用 [fts.ts](../packages/server/src/core/db/fts.ts) 的 `trigram` 分词器策略与 [search 模块](../packages/server/src/modules/search/index.ts)：

- 新增 4 张 FTS5 虚表及 `INSERT / UPDATE / DELETE` 同步触发器：`workbench_journals_fts`、`workbench_todos_fts`、`workbench_notes_fts`、`workbench_reports_fts`。
- **短词回退**：查询词任一 token 少于 3 个 Unicode 字符时，`buildFtsTrigramQuery` 返回 `null`，统一回退 `instr(lower(...), lower(q))` 精确子串匹配（保障「退款」「周报」等两字中文词同样可搜）。
- **跨库检索**：工作台搜索与全局 `⌘K` 搜索均返回分类型命中统计（笔记 / 工作志 / 待办 / 报告）及 `extractSnippet` 摘要片段。

### 3.4 Markdown 导出规范（方案 A）

支持单篇复制纯文本（去 Markdown 符号便于贴群）、单篇 `.md` 下载与**整库导出至用户显式选择的本地目录**（存在同名文件时先预览确认，不静默覆盖）：

```text
aw-workbench-export/
├── journals/
│   └── 2026-12-25.md
├── reports/
│   ├── daily/
│   │   └── 2026-12-25.md
│   └── weekly/
│       └── 2026-W52.md
├── notes/
│   └── <slug>.md
└── todos.md
```

每个导出文件包含标准 YAML frontmatter（`type`、`date`/`period`、`project`、`tags`、`status`、`source: agent-workflow`），可直接导入 Obsidian、VS Code 或 Git 仓库备份。

---

## 4. 枚举、状态机与错误码

落地时需同一提交同步更新 [08-enums-and-errors.md](08-enums-and-errors.md) 与 [09-state-machines.md](09-state-machines.md)。

### 4.1 枚举（遵守 `08 §1` `as const` 约定）

| 枚举名 | 值 |
| --- | --- |
| `WorkbenchTodoStatus` | `todo`、`doing`、`done`、`snoozed` |
| `WorkbenchTodoPriority` | `low`、`normal`、`high` |
| `WorkbenchReportKind` | `daily`、`weekly`、`custom` |
| `WorkbenchReportStatus` | `draft`、`finalized` |
| `WorkbenchReportTrigger` | `manual`、`agent`、`schedule` |
| `WorkbenchNoteSource` | `manual`、`capture`、`agent`、`knowledge`、`meeting` |
| `WorkbenchTemplateKind` | `daily`、`weekly` |

### 4.2 状态机（遵守 `06 §1.5`，状态只能经转换函数修改）

**`workbench_todos`**：
- `todo` ↔ `doing` → `done`
- `done` → `todo`（取消勾选，清空 `completed_at`）
- `todo` / `doing` → `snoozed`（更新目标 `date` 为顺延日并重置为 `todo` 或保留记录）

**`workbench_reports`**：
- `draft` → `finalized`（事件：`finalize`）
- `finalized` → `draft`（事件：`reopen`）
- 约束：**只有 `draft` 允许 AI 覆写或按模板重排**；对 `finalized` 报告发起重排时，服务端抛 `WORKBENCH_REPORT_FINALIZED`（界面提示「退回草稿」或「另存为新草稿」）。

### 4.3 领域错误码

| 错误码 | HTTP | 场景 |
| --- | --- | --- |
| `WORKBENCH_TODO_NOT_FOUND` | 404 | 待办不存在 |
| `WORKBENCH_NOTE_NOT_FOUND` | 404 | 笔记不存在 |
| `WORKBENCH_REPORT_NOT_FOUND` | 404 | 报告不存在 |
| `WORKBENCH_TEMPLATE_NOT_FOUND` | 404 | 模板不存在 |
| `WORKBENCH_TEMPLATE_BUILTIN_READONLY` | 400 | 试图修改或删除内置模板（引导复制为自定义模板） |
| `WORKBENCH_REPORT_FINALIZED` | 409 | 试图直接覆盖已定稿报告 |
| `WORKBENCH_INVALID_PERIOD` | 400 | 日期格式非法或 `periodStart > periodEnd` |

---

## 5. 程序确定性活动聚合口径（`workbench_activity`）

`workbench_activity(from, to, projectIds?, includeExcluded?)` 是纯程序只读聚合（零 AI），返回结构化时间轴条目及汇总统计。

### 5.1 五类数据来源与边界

| 来源 | 数据取得方式 | 关键字段与过滤边界 |
| --- | --- | --- |
| **任务与交付** | 查询 `tasks` 表 | 区间内创建或终态变更的任务：编号、标题、项目、当前状态、产物摘要、是否合并 |
| **Git 提交** | 经 [git.cli.ts](../packages/server/src/modules/git/git.cli.ts) `runGit` 只读执行 `git log --format=... --shortstat` | 复用 `team` 成员身份映射或项目 `git user.email` 过滤**本人提交**；仅读元信息与增删行数，**不读未授权工作树的未提交文件正文** |
| **专业协作** | 查询 `assistant_conversations`、`git_reviews`、`knowledge_conversations`、`decks`、Office 导出记录 | 标题、类型、所属项目、状态/结论一行摘要与对象 ID |
| **工作台待办** | 查询 `workbench_todos` | 区间内完成或新建/顺延的待办（含 `linked_task_id` 去重线索） |
| **工作志与笔记** | 查询 `workbench_journals`、`workbench_notes` | 当日工作志全文摘要、区间内新建或修订的笔记标题与摘要 |

### 5.2 稳定活动键与预算保护

- 每条自动活动生成确定性 `activityKey`（如 `commit:<projectId>:<sha>`、`task:<taskId>`、`review:<reviewId>`、`chat:<conversationId>`、`deck:<deckId>`），用于 `workbench_journals.excluded_activity_keys_json` 精确排除。
- **上下文预算保护（对齐 `57A A2`）**：单次聚合默认上限 `WORKBENCH_ACTIVITY_MAX_ITEMS`（如 80 条）。超过上限（例如月度/季度复盘）时，返回按项目/周归类的**紧凑统计摘要 + 关键里程碑 + `truncated: true` + `nextRange` 分页提示**，禁止截断半条 JSON 或撑爆模型上下文。

---

## 6. 与 `57` 统一主 Agent 的动态按需集成

完全遵循 [57-unified-main-agent.md §6](57-unified-main-agent.md) 与 [runtime.md (A3–A4)](design/unified-main-agent/runtime.md)：工作台不往任何 Agent 的基础提示词中写入指南，不添加首轮高频直连工具。

### 6.1 能力目录拆分

| 目录项 | 内置 Skill 来源 | 关联操作 |
| --- | --- | --- |
| `workbench-daily` | `aw-workbench` | 查某日、追加工作志、管理待办、搜索历史 |
| `workbench-notes` | `aw-workbench` | 列出、保存、追加和删除笔记 |
| `workbench-reports` | `aw-workbench` | 聚合跨项目活动、查阅与整理日报和周报、管理模板、定稿 |

### 6.2 完整应用操作清单与 `57D` 策略表（17 个操作，全部按需）

工作台属于个人，内容聚合多个项目，无法按一个项目分离。以下角色指用户直接使用的主会话，包括已选择项目和工作区的对话。按 [01 的委派边界](01-product.md#委派中的业务对象)，项目子会话不继承个人工作台，不能发现或调用这三组操作。上级可以在委派里传递需要的摘录。定时列描述第 7 节的定时整理方案，不为一般的定时唤醒授予额外操作。

所有操作通过 `app_tools(search/describe)` 发现、通过 `app_call` 执行，经 `assistant.tool-identity.ts` 在消息流与卡片中还原为真实业务操作名；“总是允许”只挂在具体操作名上，**绝不挂在 `app_call` 上**。

| 分组 | 操作短名 | 风险 | 目标范围 | 确认与授权策略 | 定时唤醒 (`source=schedule`) |
| --- | --- | --- | --- | --- | --- |
| 只读检索 (8) | `workbench_search` | `read` | 应用/个人工作台 | 按现有主会话角色开放，读取免确认 | 允许 |
| 只读检索 | `workbench_getDay` | `read` | 应用/个人工作台 | 同上 | 允许 |
| 只读检索 | `workbench_activity` | `read` | 应用/个人工作台（含已登记项目只读 Git 提交元信息） | 同上；不读未提交工作树正文 | 允许 |
| 只读检索 | `workbench_listTodos` | `read` | 应用/个人工作台 | 同上 | 允许 |
| 只读检索 | `workbench_listNotes` | `read` | 应用/个人工作台 | 同上 | 允许 |
| 只读检索 | `workbench_listReports` | `read` | 应用/个人工作台 | 同上 | 允许 |
| 只读检索 | `workbench_getReport` | `read` | 应用/个人工作台 | 同上 | 不在定时整理清单内 |
| 只读检索 | `workbench_listTemplates` | `read` | 应用/个人工作台 | 同上 | 允许 |
| 安全写入 / 草稿 (4) | `workbench_appendJournal` | `write` | 应用/个人工作台 | 走操作确认（可设单项总是允许）；**仅追加不覆盖原文**；只读/Plan 禁止 | 禁止 |
| 安全写入 / 草稿 | `workbench_upsertTodo` | `write` | 应用/个人工作台 | 同上；只读/Plan 禁止 | 禁止 |
| 安全写入 / 草稿 | `workbench_saveNote` | `write` | 应用/个人工作台 | 未传 `id` 时新建，已有 `id` 必须传 `append: true`。页面可自行编辑。只读和 Plan 不可写 | 禁止 |
| 安全写入 / 草稿 | `workbench_saveReportDraft` | `write` | 应用/个人工作台 | 同上；**仅允许写 `draft`**，禁止覆写 `finalized` | **允许（限定草稿）** |
| 配置 / 定稿 / 删除 (5) | `workbench_upsertTemplate` | `write` | 应用/个人工作台 | 默认弹结构化确认卡（展示章节与偏好差异）；禁止改内置模板 | 禁止 |
| 配置 / 定稿 / 删除 | `workbench_deleteTemplate` | `critical` | 应用/个人工作台 | 默认确认；内置模板拒绝 | 禁止 |
| 配置 / 定稿 / 删除 | `workbench_finalizeReport` | `write` | 应用/个人工作台 | 默认确认 | 禁止 |
| 配置 / 定稿 / 删除 | `workbench_deleteNote` | `critical` | 应用/个人工作台 | 默认确认 | 禁止 |
| 配置 / 定稿 / 删除 | `workbench_deleteTodo` | `critical` | 应用/个人工作台 | 默认确认 | 禁止 |

### 6.3 显式入口预载（消除多余往返）

当用户在工作台界面直接点「整理日报」「整理周报」「交给主 Agent」或「让 AI 改模板」时，按 [runtime.md A4](design/unified-main-agent/runtime.md) 直接把对应的精简指南和对象短引用（如 `date`、`periodStart/periodEnd`、`templateId`、`todoId`）预载入本轮请求，省去首跳 `app_tools.search`，预算只计一次；而在普通会话通过自然语言触发时，仍由模型自行按需发现。

---

## 7. 日报 / 周报自动生成与可选定时机制

### 7.1 三条统一入口与 4 步流水线

三条入口——① 页面一键「整理日报 / 周报」、② 任意会话自然语言请求、③ 可选定时到点触发——**全部进入同一条 4 步流水线**：

1. **确定性取证**：调用 `workbench_activity(from, to)` 拉取任务、本人提交、审查、问答、产物、待办与工作志（自动剔除用户在 `excluded_activity_keys_json` 排除的项）。
2. **读取模板规则**：调用 `workbench_listTemplates(kind)` 取得目标模板（未指定时取当前默认模板）的 `sections[]` 与 `prompt`。
3. **语义去重与证据绑定**：主 Agent 把同一需求的多次提交、讨论、任务与审查合并为清晰业务事项，按模板章节排版，输出结构化 `evidence[]`（禁止编造未出现在取证包中的数字或结论）。
4. **落盘草稿**：调用 `workbench_saveReportDraft` 写入 `status = 'draft'`，经 SSE 推送到前端。今日页展示独立「AI 草稿卡」（日报附带可勾选的 `tomorrowSuggestions[]`）；报告页新增或更新对应草稿条目。

### 7.2 可选定时草拟（复用现有定时器，严格收口）

- **默认关闭**：日常以手动一键点击为主，用户可在「模板与定时」弹窗开启工作日日报或每周五周报的后台自动草拟。
- **调度复用**：复用 [assistant.timers.ts](../packages/server/src/modules/assistant/assistant.timers.ts) 中的 `createScheduleTimer` 与 `nextSessionRun`（基于 `AppDeps.timeZone` 本机时区计算，含休眠与未开应用折叠逻辑）。
- **独立短生命周期回合**：**严禁**将 365 天的定时唤醒堆入同一个长期会话。每次到点新建一个标记 `source = 'schedule'` 的短生命周期汇总回合，只执行一次取证与草稿写入；完成后自动归档来源会话，不污染左栏会话列表。
- **最小权限边界**（对齐 [runtime.md A1 来源表](design/unified-main-agent/runtime.md)）：`source = 'schedule'` 仅放行第 6.2 节标记“允许”的 7 个只读操作与 `workbench_saveReportDraft`，硬拒绝改模板、定稿、删笔记、删待办及任何仓库/任务写入。
- **幂等与不打扰规则**：
  - 当日/本周已存在 `finalized` 报告，或自上次草稿后无任何新增活动与待办变更 → **静默跳过**，不重复调用模型；
  - 区间内 0 活动且 0 待办变动（如请假/周末）→ **静默跳过**，不生成空洞废话；
  - 应用未开错过的日报不跨天补跑（避免次日早上收到昨天的过期日报）；周报仅在当周内补跑一次；
  - 草稿就绪后仅在左栏「今日工作台」/「报告」页签呈现柔和未读提示，不弹强打断窗口。

---

## 8. REST API 与 SSE 事件（对齐 [11](11-api.md)）

所有业务操作统一经 `packages/shared/src/operations/workbench.ts` 注册（遵守 [06 §4](06-coding-standards.md)），不手写裸 route；与 MCP 按需调用共用同一个 `WorkbenchService`。

| 方法与路径 | 对应操作 / 职责 |
| --- | --- |
| `GET /workbench/day?date=YYYY-MM-DD` | 获取指定日的工作志、待办、昨日未完成摘要与自动活动流 |
| `PUT /workbench/journals/:date` | 保存工作志正文与排除活动键列表 |
| `GET /workbench/activity?from=&to=&projectIds=` | 跨项目确定性活动聚合 |
| `GET /workbench/todos` / `POST /workbench/todos` / `PATCH /workbench/todos/:id` / `DELETE /workbench/todos/:id` | 待办查询、新建、状态/日期/关联更新与删除 |
| `POST /workbench/todos/carry-over` | 批量将未完成待办顺延至目标日期 |
| `GET /workbench/notes` / `POST /workbench/notes` / `PATCH /workbench/notes/:id` / `DELETE /workbench/notes/:id` | 笔记列表、创建、编辑、置顶与删除 |
| `GET /workbench/reports` / `GET /workbench/reports/:id` / `PATCH /workbench/reports/:id` | 报告查询与手动编辑 |
| `POST /workbench/reports/generate` | 页面一键触发 AI 生成日报/周报草稿（显式预载 `workbench-reports`） |
| `POST /workbench/reports/:id/finalize` / `POST /workbench/reports/:id/reopen` | 状态机定稿与退回草稿 |
| `GET /workbench/templates` / `POST /workbench/templates` / `PATCH /workbench/templates/:id` / `DELETE /workbench/templates/:id` | 合并内置与自定义模板查询、新建、编辑、删除与设默认 |
| `GET /workbench/search?q=` | 工作台跨表 FTS5 搜索（返回分类型命中与摘要） |
| `POST /workbench/export/markdown` | 整库导出至用户显式选择的本地目录（含冲突检查） |

**新增 SSE 事件**：
- `workbench.updated`（`{ scope: 'journal' | 'todo' | 'note' | 'report' | 'template', date?, id? }`）——驱动前端 TanStack Query 精准失效刷新；
- `workbench.report.drafted`（`{ reportId, kind, trigger }`）——定时或后台草稿就绪时点亮柔和提示。

---

## 9. 前端路由与 V2 极简界面规格（对齐 [14](14-ui-spec.md)）

交互细节与视觉规范以 [V2 极简交互原型](design/personal-workbench/index.html) 为准，遵循全主题令牌与最小窗口 `1024×700` 响应式约束。

会话左栏的「今日工作台」只查询本地当天的待办，显示未完成条数（含进行中、已延后，零时隐藏）。收到工作台变更事件后同步更新。打开今日页才读取工作志、昨日未完和活动时间线，避免每次进入对话都扫描各项目的 Git 记录。

| 路由 | 页面 | 默认呈现 |
| --- | --- | --- |
| `/workbench` | 今日工作台 | 无框感居中纸面（日期、一行淡灰副文、待办清单、纯净工作志）+ 右侧安静自动活动细时间线 |
| `/workbench/reports`、`/workbench/reports/:reportId` | 日报与周报 | 左侧周期文字过滤与列表；右侧 3 控件顶栏（模板轻下拉 + `编辑/预览` + `复制发群` + `···`）+ 默认折叠的依据来源行 |
| `/workbench/notes`、`/workbench/notes/:noteId` | 专题笔记 | 左侧 FTS5 搜索框（含跨日记/待办/报告命中条）与简洁列表；右侧无框感编辑纸面 + 右上角 `···` |

**V2 极简交互硬约束**：
1. 顶栏只放 3 个无边框文字页签（`今日 / 报告 / 笔记`）+ **1 个随页切换的主按钮** + 主 Agent 抽屉图标 + **1 个 `···` 菜单**（收拢随手记 `⌘⇧N`、整理周报、显隐活动流、模板与定时、导出 MD、切换主题）。
2. 待办行尾平时 **0 按钮**，悬停/聚焦露出单个 `···`；底部仅一行无边框输入回车添加。
3. 工作志无常驻格式化按钮栏，输入 `/` 弹出插入小节菜单（会议纪要 / 排查线索 / 风险与卡点）。
4. 右侧活动时间线悬停才显「引用 / 排除」；项目筛选收进一个紧凑下拉。
5. 全局随手记浮层支持 `⌘⇧N` / `Ctrl+Shift+N`，切换去向（待办 / 工作志 / 笔记）保留已输入草稿。
6. **状态归属**（[06 §4](06-coding-standards.md)）：所有服务端实体只存 TanStack Query；Zustand 仅存纯界面状态（选中日期、活动流开合、抽屉开合）。

---

## 10. 分期实施路线与验收标准

### 10.1 三期落地

| 阶段 | 范围 | 依赖 |
| --- | --- | --- |
| **Phase 1 · 底座与极简 UI MVP** | 5 张表与 FTS5 迁移、`workbench` 服务端模块与确定性活动聚合、操作清单与 REST、`/workbench` V2 极简三视图与随手记、Markdown 导出 | 无，可独立先行 |
| **Phase 2 · 接入 `57` 主 Agent 按需闭环** | 登记 `aw-workbench` 内置 Skill 与三组能力目录项、登记 `57D` 策略表与 `assistant.tool-identity.ts` 投影、打通一键整理日报/周报与自然语言改模板、待办联动主会话/任务、周报转 PPT/Word | `57` 的 U2/U3 `app_tools` + `app_call` 就绪 |
| **Phase 3 · 可选定时草拟与体验精修** | 接入 `createScheduleTimer` 定时草拟、`source = 'schedule'` 最小权限与幂等跳过、全主题与 `1024×700` E2E 走查 | Phase 1 + Phase 2 |

### 10.2 核心验收标准（遵守 [07 · 测试规范](07-testing-standards.md)）

- **真实 SQLite 与 FTS5**：3 字符及以上走 trigram `MATCH`，2 字中文词（如「退款」「周报」）经子串回退准确命中工作志、待办、笔记与报告。
- **真实 Git 活动聚合**：`workbench_activity` 只统计本人作者提交（复用身份映射 / `user.email`），排除其他作者提交，且绝不读取工作树未提交正文。
- **保护用户原文与状态机**：`workbench_appendJournal` 只追加不覆盖；AI 重排 `finalized` 报告返回 `WORKBENCH_REPORT_FINALIZED`；修改/删除内置模板返回 `WORKBENCH_TEMPLATE_BUILTIN_READONLY`。
- **`57` 按需加载成本**：在普通 / 项目 / Build 会话首轮注入 `workbench` 后，直连应用工具数增加 **0**，System Prompt 不含任何日记或待办正文；同轮可发现并调用 `workbench_search` / `workbench_activity` / `workbench_saveReportDraft` / `workbench_upsertTemplate`。
- **定时最小权限与幂等**：`source = 'schedule'` 尝试调用 `workbench_upsertTemplate`、`workbench_finalizeReport` 或 `workbench_deleteNote` 时被硬拒绝；0 活动日或已定稿日不重复生成；跨天不补跑昨日日报。
- **Markdown 导出**：导出的目录包含完整 frontmatter 与内容，重新导入解析字段一致，目标存在同名文件时不静默覆盖。
- **界面与响应**：V2 极简版在全部主题与 `1024×700` 下无横向溢出、无被裁切的浮层菜单，无 `sleep` 驱动的脆弱测试。

---

## 11. 开放决策与待确认项

1. **周报默认自然周口径**：默认取**周一至周五**还是**周一至周日**（若周末有提交是否自动纳入当周）？建议默认取**周一至周日**（工作日无变化时等价于周一至周五，周末加班提交也不会漏记）。
2. **自定义模板是否支持导入/导出分享**：首版仅本机 SQLite 存储；后续若有团队统一周报格式需求，可增加单模板 JSON/Markdown 片段导出导入。
3. **全局随手记快捷键冲突校验**：macOS `⌘⇧N` 与 Finder/浏览器的“新建无痕/文件夹”可能重叠，落地时需在桌面菜单与 Web 监听统一核对 [14 §2](14-ui-spec.md) 与现有快捷键表，必要时备选 `⌘⌥N`。
