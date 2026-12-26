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

1. **先取证再归纳。** 日报用同一个本地日期，周报用周一至周日。需要选择模板时用 `workbench_listTemplates`。本轮先调用 `workbench_activity`，传 `reportKind`（`daily` 或 `weekly`）、`from`、`to`，按用户选择传 `reportId`、`templateId`、`projectIds`（多个项目 ID 用英文逗号分隔）。同周期有多份且目标不明时请用户选择。
2. **根据返回的事实归纳。** 等待上一步成功返回 `report`。核对 `report.current` 的原稿，保留用户的修订，原样保留限定语和发送限制。把根级 `items`、`report.todos` 和 `report.journals` 中同一事项合并，按 `report.template` 的章节与偏好自行归纳。区分已完成、待办和风险，不编造数字或结论。若结果截断，说明覆盖范围，必要时分段核实。
3. **一次提交草稿。** 调用 `workbench_saveReportDraft`，沿用原稿 `id`（新建时省略）、`kind`、`periodStart`、`periodEnd` 和 `templateId`，提交 `title`、`content` 和非空 `evidenceKeys`。同一份报告查过不同项目范围时，一并提交所选 `report.projectIds` 数组。只引用本轮该报告取证返回的活动 `key`、待办 `todo:<id>` 或工作志 `journal:<日期>`。日报的 `tomorrowSuggestions` 使用 `{ text, todoId? }`。已有待办沿用 `report.todos` 中的原始 `id`，即使已改期或重排。仅新建议省略 `todoId`，不按同名推断关联，不重建已删除或完成的待办。安排由用户自行勾选。内部待办 ID 只放在关联与证据字段，正文和建议用业务名称与核验编号。不要传来源、时间戳、人工标记或确认结果。原稿 `report.current.manuallyEdited` 为真时，即使用户要求先看修改再确认，也应直接用这次调用提交改稿。它只展示确认卡，用户同意前不会改写，勿先在聊天里再问一次。用户只要讨论或预览、未要求更新时不调用。出现确认卡就结束本轮。服务端写回成功后才能说明已保存。已定稿不可改写。
4. **工作志仅追加。** 用 `workbench_appendJournal` 保留原文。
5. **模板定制。** 内置模板只读。用户要求修改时，复制其结构创建自定义模板（`workbench_upsertTemplate`，不传内置 ID），并说明生效范围。
6. **联动其他能力。** 待办需要调研或改代码时，按项目范围使用子会话或提议工作区，原待办引用对应的会话和正式任务由应用在受理成功后关联。制作 PPT 或 Word 时，基于已保存的报告内容继续使用文稿或办公工具。
