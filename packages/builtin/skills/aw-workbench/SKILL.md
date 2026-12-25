---
name: aw-workbench
description: "Use when the user asks to search past notes/journals/todos, record daily work or meeting notes, aggregate cross-project work activity, draft daily/weekly reports from evidence, or create/update report templates via workbench_* tools."
---

# 个人工作台（aw-workbench）

当用户提到以下需求时使用本指南：
- 查以前的排查记录、会议纪要、某一天的工作志或待办（`workbench_search`、`workbench_getDay`、`workbench_listNotes`、`workbench_listTodos`）。
- 记录待办、随手记、会议纪要或追加工作志（`workbench_upsertTodo`、`workbench_saveNote`、`workbench_appendJournal`）。
- 整理日报、周报或阶段工作复盘（`workbench_activity`、`workbench_listTemplates`、`workbench_saveReportDraft`）。
- 用自然语言新增、修改或切换默认日报/周报模板（`workbench_upsertTemplate`）。

## 执行规则

1. **先取证再归纳**：整理日报/周报前，必须先调用 `workbench_activity`（按日期区间 `from`..`to`）和 `workbench_listTemplates` 获取真实任务、本人提交、审查报告、待办与工作志。严禁编造未在取证结果中出现的提交、数字或结论。
2. **去重合并**：把同一需求的讨论、任务、多次提交、代码审查与完成待办合并为清晰的业务事项，按所选模板的 `sections` 与 `prompt` 组织。
3. **不覆盖手写正文**：
   - 追加工作志一律用 `workbench_appendJournal`；
   - 写报告一律用 `workbench_saveReportDraft`（仅写 `draft`）；
   - 已定稿（`finalized`）报告不可覆写，需引导用户退回草稿或另存新草稿。
4. **模板定制**：内置模板只读。用户要求修改内置模板时，复制其结构创建新的自定义模板（`workbench_upsertTemplate`，不传内置 id），并向用户说明生效范围。
5. **联动其他能力**：
   - 从某条待办需要调研或改代码时，按项目范围使用子会话或提议工作区，完成后把 `linkedTaskId` / `linkedConversationId` 回挂待办；
   - 报告需要做成 PPT 或 Word 时，基于已保存的报告内容继续使用文稿或办公工具。
6. **预算保护**：当 `workbench_activity` 返回 `truncated: true` 时，按子区间分段读取并在报告中说明覆盖范围。
