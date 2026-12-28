# 58 · 个人工作台的记录、活动聚合与日报周报

**个人工作台详细设计 · 与 [59 工作连续性](59-work-continuity.md) 对齐**　｜　初稿 2026-12-25　｜　[57 统一主 Agent](57-unified-main-agent.md)

> 工作台按天汇集真实工作记录。用户可以随手记事、接着昨天的待办继续工作，也可以整理一份有据可查的日报。定时整理不会改写人工修订。

本文定义目标行为。以 [`6732b82e`](https://github.com/wangyufengsky/agent-workflow/commit/6732b82e55168cd093cacc256d2e5cc03006ccf8) 为基线，涉及 59 的改动按其六个 PR 实施。当前接口和库表仍以已合入的契约与迁移为准。

[V2 极简交互原型](design/personal-workbench/index.html) ｜ [57 · 统一主 Agent](57-unified-main-agent.md) ｜ [57A · 运行时与协议](design/unified-main-agent/runtime.md) ｜ [57D · 工具策略清单](design/unified-main-agent/tool-scopes.md) ｜ [22 · 定时任务](22-scheduled-tasks.md)

---

## 1. 定位、原则与边界

### 1.1 产品定位

个人工作台按天、按周组织跨项目工作。左侧入口关注今天还要做什么，工作志和笔记记录沟通与结论，报告汇总可核实的进展。支持全文检索、手动或定时整理、模板定制和 Markdown 导出。范围不含块编辑器、知识图谱、看板和云盘同步。

### 1.2 五条设计原则

1. **操作就近完成。** 遵循 [01 §2](01-product.md)，常用操作直接可达，次要操作收进菜单。
2. **服务端收集事实。** 页面和定时整理采用无工具的单轮文档归纳。自然语言请求由主 Agent 按需取证，二者共享模板、证据和保存规则。
3. **手写内容优先。** 工作志和笔记允许追加，报告自动保存。重新整理人工稿要得到明确同意，安排明日待办由用户单独操作。
4. **按需接入主会话。** 三组工作台能力通过 `app_tools` 和 `app_call` 发现及执行。普通首轮不增加直连工具，也不注入工作台正文。
5. **记录可带走。** SQLite 保存原始数据，FTS5 支持检索，可导出含 YAML frontmatter 的 Markdown 目录。

### 1.3 与现有模块的边界

| 现有模块 | 定位与职责 | 与个人工作台的关系 |
| --- | --- | --- |
| 助手记忆（[assistant.memory.ts](../packages/server/src/modules/assistant/assistant.memory.ts)） | 极精简长期偏好与经验，每轮自动注入上下文 | 工作台存完整工作记录，**不自动注入上下文**。支持把某篇笔记一键「提炼为助手记忆」候选 |
| 需要你处理（Inbox） | AI 执行中阻塞等你处理的请求（提问 / 权限 / 失败 / 待合并） | 个人待办是**人规划与跟进的事**，两者独立，互不混入徽标计数 |
| 知识问答（[18](18-knowledge.md)） | 单项目只读带引用调研 | 问答结论可沉淀为专题笔记。专题笔记可作为跨项目背景供主 Agent 按需检索 |
| 需求计划（[34](34-initiatives.md)） | 多阶段工作包 | 交给主会话或转为正式任务，按真实回执关联 `linkedConversationId` 和 `linkedTaskId` |
| 项目定时任务（[22](22-scheduled-tasks.md)） | 单项目开发流程 | 工作台只定时整理跨项目日报或周报。复用时区和计时能力，不创建开发任务或唤醒聊天 |

---

## 2. 用户旅程与核心场景

| 场景 | 用户操作 | 结果 |
| --- | --- | --- |
| 晨间启动 | 进入今日 | 查看日期、未完成事项和活动计数。昨日待办可按原 ID 顺延或忽略提示 |
| 记录和交接 | 随手记、写工作志、打开待办菜单 | 支持快捷键和 `/` 插入小节。「交给主 Agent」带入原待办引用，发送前可移除 |
| 活动追踪 | 在时间线引用或排除 | 引用追加到工作志，排除项不参与本次取证 |
| 收工写日报 | 点「整理日报」 | 成功后今日卡片与报告页共用一份草稿。可直接编辑、复制或单独「安排到明天」 |
| 周报 | 从报告页点「整理周报」 | 按所选日期所在周的周一至周日整理，成功后选中该周报。可核对依据、复制纯文本，或通过主 Agent 继续制作 Word、PPT |
| 自然语言改模板 | 告诉主 Agent「加上周风险预警，去掉提交细节」 | 原会话按确认流程调用 `workbench_upsertTemplate`，更新后模板下拉可选 |
| 跨会话召回 | 在项目主会话询问「上周退款超时怎么解决的」 | 按需调用 `workbench_search`，按 ID 打开原记录 |

---

## 3. 数据模型与 SQLite 存储（方案 A）

沿用 [10](10-data-model.md) 与 [数据库模块](../packages/server/src/core/db/database.ts) 的 WAL、外键和迁移规范。时间为 epoch 毫秒，布尔值用 SQLite 整数。以下列出目标结构，新增列见[报告表](#report-fields)。

### 3.1 五张核心业务表

#### `workbench_journals`（每日工作志）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `date` | TEXT | PRIMARY KEY | 本机时区自然日 `YYYY-MM-DD` |
| `content` | TEXT | NOT NULL DEFAULT `''` | 用户手写 Markdown 正文 |
| `excluded_activity_keys_json` | TEXT | NOT NULL DEFAULT `'[]'` | 该日用户排除不纳入日报依据的活动键列表 |
| `updated_at` | INTEGER | NOT NULL | 最近更新时间 |

> 活动从现有业务表和 Git 元信息读取。生成报告成功时保存实际引用的证据，定稿不重新取证。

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

索引为 `(date, status)`、`(project_id)`、`(updated_at)`。

#### `workbench_notes`（专题笔记）

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID |
| `title` | TEXT | NOT NULL | 允许空字符串。显示名取标题、正文首个非空行或「未命名笔记」，不回写展示名 |
| `content` | TEXT | NOT NULL DEFAULT `''` | Markdown 正文 |
| `tags_json` | TEXT | NOT NULL DEFAULT `'[]'` | 字符串数组 |
| `project_id` | TEXT | NULL → `projects.id` ON DELETE SET NULL | 可选关联项目 |
| `pinned` | INTEGER | NOT NULL DEFAULT 0 | `0 \| 1` 置顶标记 |
| `source_type` | TEXT | NOT NULL DEFAULT `'manual'` | `manual \| capture \| agent \| knowledge \| meeting` |
| `source_id` | TEXT | NULL | 来源会话 / 知识问答 / 报告 ID（删除来源不级联删除笔记） |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

索引为 `(pinned, updated_at)`、`(project_id)`。

#### `workbench_templates`（日报 / 周报模板）

内置模板来自[共享常量](../packages/shared/src/constants/workbench.ts)，只读。自定义模板存入本表，读取时合并两类模板。

| 列 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | TEXT | PRIMARY KEY | UUID（自定义） |
| `name` | TEXT | NOT NULL | 模板名称 |
| `kind` | TEXT | NOT NULL | `daily \| weekly` |
| `sections_json` | TEXT | NOT NULL | 章节标题数组（至少 1 项） |
| `prompt` | TEXT | NOT NULL DEFAULT `''` | 语气、粒度、过滤规则偏好说明 |
| `is_default` | INTEGER | NOT NULL DEFAULT 0 | 同 `kind` 下最多一条为 `1`（事务内互斥切换） |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

默认项沿用设置键 `workbench.defaultDailyTemplateId`、`workbench.defaultWeeklyTemplateId` 和已有的模板解析逻辑，不为选中的内置模板复制一行。

<a id="report-fields"></a>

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
| `tomorrow_suggestions_json` | TEXT | NOT NULL DEFAULT `'[]'` | [明日计划](#tomorrow)的 `{ text, todoId? }[]`，沿用原列 |
| `source_conversation_id` | TEXT | NULL → `assistant_conversations.id` ON DELETE SET NULL | 自然语言请求的真实来源会话。按钮和定时新建时为空，重整已有日报时保留原来源，其他主会话接手时更新 |
| `trigger` | TEXT | NOT NULL | `manual`、`agent`、`schedule`，记录最近一次整理的触发方式 |
| `manually_edited`（59 PR 2） | INTEGER | NOT NULL DEFAULT true | `manuallyEdited`。手工编辑后置为真，历史稿保留为受保护稿。新生成且未手改的草稿为假 |
| `evidence_at`（59 PR 3） | INTEGER | 可空 | `evidenceAt`，本次跨项目取证的开始时间，随成功结果写入。没有可靠起点时不自动重写 |
| `created_at` / `updated_at` | INTEGER | NOT NULL | 创建与更新时间 |

索引为 `(kind, period_start, period_end)`、`(status, updated_at)`。手改、定稿和安排待办不能推进取证时间。用增量迁移补列，原有证据与建议原文保留。

### 3.2 定时整理偏好

沿用[现有设置](../packages/shared/src/constants/settings.ts)，两项默认关闭，用户可调整日期、时间和模板。

- `workbench.scheduleDaily` 默认工作日 18:30，模板 `builtin-daily-standard`。
- `workbench.scheduleWeekly` 默认周五 17:00，模板 `builtin-weekly-tech`。

### 3.3 FTS5 统一全文检索

沿用 [FTS5](../packages/server/src/core/db/fts.ts) 与[搜索模块](../packages/server/src/modules/search/index.ts)。工作志、待办、笔记和报告沿用 `workbench_journals_fts`、`workbench_todos_fts`、`workbench_notes_fts`、`workbench_reports_fts` 和增删改触发器。长词走 trigram，查询含短于三个字符的词时直接做子串匹配，保证「退款」「周报」可搜。工作台和全局 `⌘K` 逐条展示命中摘要，按原 ID 打开笔记、待办和报告，按日期打开工作志。待办顺延后重新读取实际日期，删除后提示失效。工作台搜索打开记录后，后退回到原搜索词和结果列表。

### 3.4 Markdown 导出规范（方案 A）

「复制发群」复制当前正文的纯文本，「复制 Markdown」保留原始 Markdown，导出预览复制含文件元数据的完整内容。支持导出到用户指定目录。预览加载成功后才可复制、下载或导出到目录，同名文件经确认再覆盖。预览按完整相对路径选中文件，目标已删或不在本次预览范围内时须重新选择。文件名沿用[导出逻辑](../packages/server/src/modules/workbench/workbench.export.ts)的 ID 短后缀以区分同名记录。

```text
aw-workbench-export/
├── journals/
│   └── 2026-12-25.md
├── reports/
│   ├── daily/
│   │   └── 2026-12-25-<id>.md
│   └── weekly/
│       └── 2026-W52-<id>.md
├── notes/
│   └── <slug>-<id>.md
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

- 待办按[既有转换](09-state-machines.md)处理开始、暂停、完成、重新打开和延后。顺延沿用原待办 ID，更新目标日期并保留关联，已完成项不会被自动重开。
- 报告由 `finalize` 将 `draft` 转为 `finalized`，由 `reopen` 退回。已定稿的正文、模板、证据不能直接重排或改写。明确退回后保留人工保护。`manuallyEdited` 表示编辑来源，不增加业务状态。

### 4.3 领域错误码

| 错误码 | HTTP | 场景 |
| --- | --- | --- |
| `WORKBENCH_TODO_NOT_FOUND` | 404 | 待办不存在 |
| `WORKBENCH_NOTE_NOT_FOUND` | 404 | 笔记不存在 |
| `WORKBENCH_REPORT_NOT_FOUND` | 404 | 报告不存在 |
| `WORKBENCH_TEMPLATE_NOT_FOUND` | 404 | 模板不存在 |
| `WORKBENCH_TEMPLATE_BUILTIN_READONLY` | 400 | 试图修改或删除内置模板（引导复制为自定义模板） |
| `WORKBENCH_REPORT_FINALIZED` | 409 | 试图直接覆盖已定稿报告 |
| `WORKBENCH_EDIT_CONFLICT` | 409 | 写入版本落后于当前记录，或试图未核对版本就覆盖人工稿 |
| `WORKBENCH_REPORT_AMBIGUOUS` | 409 | 同周期有多份报告，按 `details.reportIds` 选择目标 |
| `WORKBENCH_REPORT_EMPTY` | 400 | 所选范围没有可用的记录 |
| `WORKBENCH_REPORT_INVALID` | 502 | 模型返回的结构、正文或证据引用无效 |
| `WORKBENCH_REPORT_UNAVAILABLE` | 503 | 文档模型未连接或已断开 |
| `WORKBENCH_REPORT_TIMEOUT` | 504 | 单轮整理在 90 秒内未完成 |
| `WORKBENCH_INVALID_PERIOD` | 400 | 日期格式或区间不合法，日报不满或超过一天，周报不符合周一至周日 |

---

## 5. 程序确定性活动聚合口径（`workbench_activity`）

`workbench_activity` 是只读聚合，按 `from`、`to`、`projectIds?`、`includeExcluded?` 返回结构化时间线和统计。提供 `reportKind` 时按 §7.1 取证，可指定 `reportId`、`templateId`。报告资料始终过滤排除项。

### 5.1 五类数据来源与边界

| 来源 | 数据取得方式 | 关键字段与过滤边界 |
| --- | --- | --- |
| **任务与交付** | 查询 `tasks` 表 | 按区间读取任务编号、标题、项目和当前状态。交付和合并以实际记录为准 |
| **Git 提交** | 经 [git.cli.ts](../packages/server/src/modules/git/git.cli.ts) `runGit` 只读执行 `git log --format=... --shortstat` | 复用 `team` 成员身份映射或项目 `git user.email` 过滤**本人提交**。仅读元信息与增删行数，**不读未授权工作树的未提交文件正文** |
| **专业协作** | 查询 `assistant_conversations`、`assistant_turns`、`git_reviews`、`knowledge_conversations`、`decks`、Office 导出记录 | 标题、类型、所属项目、状态或结论摘要与对象 ID。未归档会话按更新时间及轮次起止时间归入相应日期，同一区间内按会话去重，次日续聊后仍可补写前一天的日报 |
| **工作台待办** | 查询 `workbench_todos` | 时间线保留完成记录。整理报告另读区间内的待办及关联，原 ID 随记录进入明日计划 |
| **工作志与笔记** | 查询 `workbench_journals`、`workbench_notes` | 工作志按日期单独读取。活动时间线提供区间内新建或修订的笔记标题与摘要 |

### 5.2 稳定活动键与预算保护

- 活动键如 `commit:<projectId>:<shortSha>`、`task:<taskId>` 和 `chat:<conversationId>` 用于精确排除和回查。待办和工作志沿用原 ID 和日期。
- 使用 [`WORKBENCH_ACTIVITY_MAX_ITEMS`](../packages/shared/src/constants/workbench.ts)。若 `truncated` 为真，归纳内容说明覆盖范围。主会话可按较短区间继续取证，不得把部分记录称作全部结果。

---

## 6. 与 `57` 统一主 Agent 的动态按需集成

工具发现沿用 [57 §6](57-unified-main-agent.md) 与 [57A](design/unified-main-agent/runtime.md)。工作台指南不写入基础提示词，不增加首轮直连工具。

### 6.1 能力目录拆分

| 目录项 | 内置 Skill 来源 | 关联操作 |
| --- | --- | --- |
| `workbench-daily` | `aw-workbench` | 查某日、追加工作志、管理待办、搜索历史 |
| `workbench-notes` | `aw-workbench` | 列出、保存、追加和删除笔记 |
| `workbench-reports` | `aw-workbench` | 聚合跨项目活动、查阅与整理日报和周报、管理模板、定稿 |

### 6.2 完整应用操作清单与 `57D` 策略表（17 个操作，全部按需）

仅限用户直接使用的普通、项目和 Build 主会话。按 [01 的委派边界](01-product.md#委派中的业务对象)，子会话不继承个人工作台，不能发现或调用以下操作。按钮和定时归纳不使用这张工具表，也不改变一般定时唤醒的权限。

通过 `app_tools` 发现、`app_call` 执行，沿用原操作名、确认、回执与「总是允许」范围。

| 分组 | 操作短名 | 风险 | 目标范围 | 确认与授权策略 |
| --- | --- | --- | --- | --- |
| 只读检索 (8) | `workbench_search` | `read` | 应用/个人工作台 | 按现有主会话角色开放，读取免确认 |
| 只读检索 | `workbench_getDay` | `read` | 应用/个人工作台 | 同上 |
| 只读检索 | `workbench_activity` | `read` | 应用/个人工作台（含已登记项目只读 Git 提交元信息） | 同上。不读未提交工作树正文 |
| 只读检索 | `workbench_listTodos` | `read` | 应用/个人工作台 | 同上 |
| 只读检索 | `workbench_listNotes` | `read` | 应用/个人工作台 | 同上 |
| 只读检索 | `workbench_listReports` | `read` | 应用/个人工作台 | 同上 |
| 只读检索 | `workbench_getReport` | `read` | 应用/个人工作台 | 同上 |
| 只读检索 | `workbench_listTemplates` | `read` | 应用/个人工作台 | 同上 |
| 安全写入 / 草稿 (4) | `workbench_appendJournal` | `write` | 应用/个人工作台 | 走操作确认（可设单项总是允许）。**仅追加不覆盖原文**。只读/Plan 禁止 |
| 安全写入 / 草稿 | `workbench_upsertTodo` | `write` | 应用/个人工作台 | 沿用单项确认。只读/Plan 禁止 |
| 安全写入 / 草稿 | `workbench_saveNote` | `write` | 应用/个人工作台 | 未传 `id` 时新建，已有 `id` 必须传 `append: true`。页面可自行编辑。只读和 Plan 不可写 |
| 安全写入 / 草稿 | `workbench_saveReportDraft` | `write` | 应用/个人工作台 | 按 §7 保护人工稿，只写草稿。只读和 Plan 不可写 |
| 配置 / 定稿 / 删除 (5) | `workbench_upsertTemplate` | `write` | 应用/个人工作台 | 默认弹结构化确认卡（展示章节与偏好差异）。禁止改内置模板 |
| 配置 / 定稿 / 删除 | `workbench_deleteTemplate` | `critical` | 应用/个人工作台 | 默认确认。内置模板拒绝 |
| 配置 / 定稿 / 删除 | `workbench_finalizeReport` | `write` | 应用/个人工作台 | 默认确认 |
| 配置 / 定稿 / 删除 | `workbench_deleteNote` | `critical` | 应用/个人工作台 | 默认确认 |
| 配置 / 定稿 / 删除 | `workbench_deleteTodo` | `critical` | 应用/个人工作台 | 默认确认 |

### 6.3 显式交接

「交给主 Agent」按 [59 PR 4](59-work-continuity.md#pr4)选择接收目标。待办和笔记使用可移除的 `workRefs`，模板要求放入可编辑输入。打开或取消不发消息，也不改剪贴板。用户发送时按实际引用读取记录，记忆和模板写入沿用原确认。整理日报、周报的按钮直接走 §7 的页面路径。

未关联时按记录的项目准备草稿，无项目时用普通对话。已关联的待办优先打开原主会话，归档、项目不符、委派、工作区不可用、缺少信任或无个人工作台权限时说明原因，用户可选择新对话。实际受理后再按原关联回挂会话。正式任务创建成功且原发言只有一条明确的待办、关联仍有效时，回填空缺的任务 ID，取消或失败不回填。

---

<a id="reports"></a>

## 7. 日报、周报与明日计划

### 7.1 取证和写入规则共用，归纳按入口执行

| 入口 | 谁负责归纳 | 谁负责保存 |
| --- | --- | --- |
| 点击整理或换模板 | 工作台准备资料，调用一次 [`promptDocument`](../packages/server/src/modules/workbench/workbench.ai-runner.ts) | 工作台服务按实际目标写入草稿，返回保存后的报告 |
| 定时整理 | [工作台定时器](../packages/server/src/modules/workbench/workbench.scheduler.ts)判定需要更新后走相同的文档调用 | 同一服务，只处理 §7.2 允许的目标 |
| 主会话里的自然语言请求 | 主 Agent 按需取得 [`aw-workbench`](../packages/builtin/skills/aw-workbench/SKILL.md) 指南、活动、工作志、待办和模板后自行归纳 | 经 `workbench_saveReportDraft` 调同一服务，不再调用第二次模型 |

按钮和定时用 [`SessionPurpose.Document`](../packages/server/src/modules/opencode/opencode.dispatch.ts) 的单次调用，沿用[文档角色的无工具配置](../packages/server/src/modules/opencode/opencode.config.ts)。它只接收准备好的资料，不创建用户聊天，不预载助手工具。普通、项目和 Build 主会话继续走 §6。

**今日工作台 → 整理日报** 沿用一次点击生成并保存草稿的流程。手动整理或换模板时，[日报材料](../packages/server/src/modules/workbench/workbench.daily-review.ts)在活动、工作志和待办之外补充以下信息。

- 仅处理本次活动中保留的会话。按应用时区读取当日有效的用户发言和助手正文，合并流式片段，沿用跨会话凭据过滤。思考过程、工具输出和附件正文不参与。子任务按当天实际交付的结论归纳，父子会话均在范围内时提供关联，合并重复进展。
- 每个会话的新增正文最多 4,000 字符，合计最多 24,000 字符。长记录优先保留回传和首尾，分段抽取中间讨论并标明截取。摘录只送给本次文档模型，活动列表、证据卡、工作台工具、周报和定时任务不新增对话正文。
- 提供各类活动数量、当天待办完成数与剩余数。只关联本次范围内的任务和会话。按模板区分已完成、调查结论、待核实与后续安排，清单与实际进展不符时在草稿中提醒。整理不改待办状态，手改稿、定稿和明日计划继续按原规则处理。
- 再次整理自动生成的日报时，以最新记录为准。保留仍关联未完成待办的计划，去掉已完成事项的旧计划。完成待办计入活动统计，详情只在清单中提供一次。手改稿和主会话草稿继续带上原文及要求。
- 手动日报的待办全部完成且没有明日计划时，模型可以省略计划字段或返回 `null`，表示空列表。可解析仅包裹完整 JSON 的单个代码块。待办编号与 `todo:` 证据键只按本次资料的完整编号互认，同名事项不按标题匹配。无效正文、未知引用和错误对象仍拒绝写入。

1. **选定目标。** 日报取选中的本地日期，周报取该日所在的周一至周日。指定了报告 ID 就按该 ID、类型和周期继续。未指定时，页面按类型和完整周期查报告列表，选稿不等时间线刷新。存在多份同周期报告且无法确定目标时，手动入口让用户选择，定时跳过。不会默认替换最近更新的一份。未指定模板时沿用对应类型的默认模板，定时按设置中选定的模板执行。
2. **取证。** 取证开始时记录时间。先一起读取本地记录，再分批查询各项目 Git。日视图的并行刷新只共享相同项目、身份和日期范围内尚未完成的 Git 读取。正式整理始终独立取证。工作台按日期、项目和排除项汇集记录，保留活动键、待办 ID、工作志日期。工作志没有项目归属，限定项目时应用排除项，正文不跨入指定项目的资料。取当前模板的章节和偏好，重排时保留用户要求。程序提供可核实的事实，不预写一篇含业务结论的规则稿。
3. **归纳。** 同一事项合并描述，风险与进展有据可查。单轮文档结果在 90 秒内按[工作台契约](../packages/shared/src/contracts/api/workbench.ts)验证标题、正文、非空证据键和建议项，引用只能来自本次取证。无连接、超时、空正文、错误对象、格式不合法或引用无效时明确报告失败。禁止将模型原始返回串或规则生成的内容当作成功结果。
4. **保存。** 服务端从调用上下文确定来源，按实际证据保存一次。模型执行不占用数据库事务。来源、人工标记和确认结果由服务端根据真实操作确定，模型不能指定。写入时重新读取目标，已修改、定稿或删除时终止过时写入，首次创建也核实期间是否已有当期目标。失败不改变原稿、取证时间和待办，不发送生成成功事件。

### 7.2 自动更新只处理未经人工修改的草稿

沿用[调度模块](../packages/server/src/modules/schedules/index.ts)的 `createScheduleTimer`、`foldDueTimes`、`nextRunAfter` 和应用时区。定时只处理跨项目日报、周报。错过的日报不跨天补，周报仅在同周内补一次。

| 当期情况 | 定时行为 | 用户主动整理 |
| --- | --- | --- |
| 有可用事实，尚无报告 | 生成一份草稿 | 生成一份草稿 |
| 未手改的草稿 | 发现新活动、待办或工作志更新时，更新原 ID | 重新取证并更新原 ID |
| 有人工修订或历史稿来源不明 | 不写入，有新进展时在原位置提示 | 覆盖前确认一次，取消保留原稿。聊天已有对应确认时不重复询问 |
| 已定稿 | 跳过 | 明确退回草稿后继续 |
| 无可用事实 | 跳过 | 说明没有可整理记录，不生成空稿 |

- 用户修改标题或正文时一起保存人工标记。明确重新整理后继续保护这份稿。仅凭 `trigger` 无法判断用户是否编辑过。
- 定时用上次成功的 `evidenceAt` 与记录时间比较，避免把取证后、写入前出现的进展算作已经处理。项目限定的整理将该值留空，缺少可靠取证起点的报告不参与定时覆盖。没有取证起点的手稿只提示创建后新增的记录。正文修改或安排待办都会更新版本，不能因此清掉提示。无新记录时不重复请求。Git 以提交时间（与日期过滤一致）计入活动。Git 时间只精确到秒，取证后同秒新提交或后来同步到本地的较早提交可能漏过时间判断，主动整理会重新读取所选范围。
- 生成结束，后台只更新原入口。定时失败在工作台显示原因，不自动转到其他生成方式。

<a id="tomorrow"></a>

### 7.3 明日计划

`tomorrowSuggestions` 使用 `{ text: string, todoId?: string }[]`。取证时带上原待办 ID，模型引用已有事项必须返回对应 ID。服务端按取证范围核实，不能按标题猜测。历史字符串仅在读取边界转成 `{ text }`，不自动采纳，后续写入只用新格式。新提交的建议最多 20 条，每条最多 300 字。旧版归纳可能写入更多或更长的建议，读取时保留全文与原位置。超过待办标题上限的旧建议可读，页面说明无法直接安排，不截断内容。

- 点「安排到明天」才处理用户勾选的建议，日期是日报所属日的次日。有 `todoId` 就读取原事项，沿用昨日顺延逻辑。已安排、已完成或已移往更晚日期的项保持现状。原事项已删除时明确提示，不能借此新建同名事项。
- 新建议没有 `todoId`，选中后创建一次并将实际 ID 写回建议。移动、创建和回填同一事务完成，再次打开按关联记录显示。重排时把已关联的待办带入取证，保留原 ID，即使它已顺延到报告周期之外。安排只更新关联，不改变报告正文、定稿状态或取证时间。
- 生成、手工保存、重排、复制、定稿均不自动创建待办。无需建议专用表或历史 JSON 迁移。

---

## 8. 操作与事件

[工作台操作清单](../packages/shared/src/operations/workbench.ts)统一注册 REST 接口，详见 [11](11-api.md)。工作台页面和助手通过同一个 [WorkbenchService](../packages/server/src/modules/workbench/workbench.service.ts) 执行业务规则。下表路径省略 `/workbench` 前缀。

| 对象 | 现有接口 | 59 的行为要求 |
| --- | --- | --- |
| 工作日、活动、检索 | `GET /day`、`GET /activity`、`GET /search` | 依据、过滤与定位使用同一对象标识 |
| 工作志 | `PUT /journals/:date`、`POST /journals/:date/append` | 正文按 `updatedAt` 替换。排除活动只提交一项，明确追加每次保留 |
| 待办 | `GET /todos`、`POST /todos/upsert`、`POST /todos/carry-over`、`DELETE /todos/:id` | 顺延保留原 ID 及项目、会话和任务关联 |
| 笔记 | `GET /notes`、`POST /notes/save`、`DELETE /notes/:id` | 页面按 `updatedAt` 保存已有笔记，空标题可保存。助手对已有笔记只追加 |
| 报告 | `GET /reports`、`GET /reports/:id`、`PATCH /reports/:id`、`DELETE /reports/:id` | 手工编辑按 `updatedAt` 自动保存，预览不写入 |
| 整理和写草稿 | `POST /reports/generate`、`POST /reports/draft` | 前者发起页面整理。写草稿操作区分直接手写和主会话按本轮证据提交，成功只返回已保存的报告 |
| 明日计划 | `POST /reports/:id/arrange` | 仅页面。提交当前 `updatedAt` 和从 0 开始的勾选位置 `positions`，返回含真实待办 ID 的日报。换版时 409 返回当前报告，重新核对后再选 |
| 定稿和退回 | `POST /reports/:id/finalize`、`POST /reports/:id/reopen` | 状态转换遵守 §4.2 |
| 模板 | `GET /templates`、`POST /templates/upsert`、`DELETE /templates/:id` | 内置只读，修改偏好可创建自定义模板 |
| 导出 | `GET /export/preview`、`POST /export/markdown` | 预览与实际导出范围一致，同名冲突须确认 |

「安排到明天」按 [§7.3](#tomorrow) 一次处理勾选项，复用工作台顺延。`GET /todos?ids=…` 支持通过逗号分隔的 ID 批量读取关联，`GET /notes?id=…` 用于按 ID 返回原笔记。

事务成功后沿用 `workbench.updated` 刷新数据，`workbench.report.drafted` 通知实际报告 ID、类型、周期和来源。`workbench.report.failed` 记录本次启动期间的定时错误，直到同类型同周期整理成功。事件不得清空正编辑的稿或替用户切页。

---

## 9. 工作台交互

沿用 [V2 原型](design/personal-workbench/index.html) 的布局与 [14](14-ui-spec.md) 的主题和响应式要求。操作语义以本文与 [59](59-work-continuity.md) 为准。已有 `/workbench` 下按页签和目标定位，搜索、历史引用、生成结果共用打开方法。

会话左栏的「今日工作台」只查询本地当天的待办，显示未完成条数（含进行中、已延后，零时隐藏）。收到工作台变更事件后同步更新。打开今日页才读取工作志、昨日未完和活动时间线，避免每次进入对话都扫描各项目的 Git 记录。

| 页签 | 默认呈现和操作 |
| --- | --- |
| 今日 | 居中纸面显示日期、待办、工作志和日报。侧面是可收起、按项目筛选的活动时间线。悬停或键盘聚焦可引用、排除活动或打开待办菜单 |
| 报告 | 左侧周期筛选和列表，右侧模板、编辑或预览、复制发群、报告操作和折叠的依据。手动生成时若仍在原位置，按返回类型及 ID 一起切换，不显示上份报告的操作 |
| 笔记 | 跨类型检索和编辑区。编辑中的笔记按 ID 恢复，允许先写正文。没有标题时显示正文首个非空行，摘要从下一行开始。全空时显示「未命名笔记」 |

- 顶栏保持三个页签、一个随页切换的主按钮、主 Agent 和更多菜单。工作志用 `/` 插入小节。
- 「随手记」可从菜单或 `⌘⌥N`、`Ctrl+Alt+N` 打开。直接输入，回车换行，`⌘Enter` 或 `Ctrl+Enter` 保存。取消后从另一入口打开，文字、去向和项目选择仍在。工作志按日期追加，只在待办和笔记显示项目选择。原项目失效时保留输入，可重新选择项目或跨项目。
- 「模板与定时」使用工作台弹窗。列表刷新时保留各模板未保存的输入。连续修改定时时间按顺序写入，开关和模板读实际设置，失败在原处显示。
- 工作志、笔记及报告自动保存。离开时提交，失败保留输入。定稿、重排及笔记转交只等待当前编辑器自己的保存结果。保存成功后立即用回执中的正文和版本继续操作，无需等待列表刷新。等待保存时改看另一条记录，先前的明日勾选或笔记转交不再生效，返回原记录也不恢复。已明确发起的定稿仍按原报告版本完成校验。同一窗口内按点击顺序写入剪贴板，写入完成后才提示复制成功。写入失败时提示手动复制，原文仍可选取。
- 按 [06 §4](06-coding-standards.md) 使用 TanStack Query 管理已保存数据。界面仅保留定位、开合和未提交编辑，不另存一份整篇报告供今日卡使用。

---

## 10. 验收标准

按 [07](07-testing-standards.md) 执行。六个 PR 的归属、旧逻辑删除和 12 项复验见 [59](59-work-continuity.md)，本节保留工作台整体要求。

| 场景 | 通过条件 |
| --- | --- |
| 检索与记录 | 临时 SQLite 中中英文长短词均能查到原记录，空标题正文可找回。导出包含正文与元数据，同名文件未经确认不覆盖 |
| 真实取证 | 临时 Git 仓库只计本人提交，排除项不进证据，不读取工作树未提交正文 |
| 主会话与委派 | 普通、项目、Build 首轮无新增直连工具或工作台正文。主会话能按需搜索、取证、写草稿、定制模板。子会话不能发现或调用这些操作 |
| 页面和定时 | 无工具单轮归纳，无新增普通聊天。失败不写报告。定时跳过人工稿、定稿、无变化和空周期。跨日不补昨日日报，模型执行期间的新增记录下一次仍可发现 |
| 保护原文 | 追加不覆写，手改稿未经明确确认不能重排，已定稿报告、只读内置模板的写入按 §4 拒绝 |
| 待办和交接 | 已有事项顺延后 ID 不变，新建议只创建一次，同名事项独立。转交时目标对话、原草稿和引用均正确 |
| 界面 | 所有主题及 `1024×700` 下无横向溢出或菜单裁切。切页不丢输入，失败无成功提示，后台不抢焦点 |

## 11. 其他边界

模板当前只在本地保存，分享与导入导出另议。按 [14](14-ui-spec.md) 核对不同平台的快捷键提示。工作台菜单和应用快捷键共用同一个随手记窗口。
