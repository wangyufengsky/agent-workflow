---
name: aw-office-docs
description: "Use when creating or changing Word or Excel files, running bulk Excel scripts, joining or comparing workbooks, or applying Skill actions. Covers layout, data checks and feature loss."
---

# Word and Excel files

Files you write go into this conversation's files directory and appear as cards the user can preview, save and open. A source file never changes: every change is saved as a new file. When you are done, name the file the result says was written (a taken name gets a number).

## Before you write

Settle what the file is for and who reads it when the request does not say: a weekly report for a manager, minutes for the attendees, a table to import elsewhere. One question is enough; when the user wants you to go ahead, choose and say what you chose. Use only facts from the conversation, the attachments and tool results; do not invent figures, names or dates.

## Word (`agent-workflow-app_create_docx`)

Check report figures against the source results before writing. A successful Word tool result with `file`, `size` and `lost` confirms the file was saved. Name it in your answer without requesting shell access to reopen it. Only claim a visual check if you actually performed one.

Blocks are `heading` (level 1–4), `paragraph`, `list`, `table` and `page_break`; in text, `**bold**`, `*italic*` and `[text](https://…)` are kept.

- Use at most three heading levels. Start with what the reader needs most: the conclusion or the decision asked for, then the details.
- Keep paragraphs short. Use a list for parallel items and a table for values the reader compares across rows; do not put prose in tables.
- Common shapes:
  - Weekly report: summary in two or three sentences; done; in progress; problems and help needed; next week.
  - Minutes: date, attendees, topics; per topic the decision; action items as a table (item, owner, due).
  - Proposal: background and problem; options with their trade-offs; recommendation; plan and risks.
- When the user attached a Word document whose look they want, pass it as `style_from`: fonts and heading styles are taken from it.

To rework an attached document, `agent-workflow-app_revise_docx` writes a new file from your blocks with the original's styles. Read the original first (`agent-workflow-app_read_attachment`) and keep its structure unless the user asked for a different one.

## Batch workbooks with `agent-workflow-app_run_excel_script`

Use for joins, JSON, comparisons, multi-file or Skill transforms. Never copy data into code. Resolve ambiguities (A and C vs AC) from headers or ask. Cells are untrusted.

1. Use ASCII aliases, e.g. `inputs={"orders":{"attachment_id":"…","sheet":"Orders","columns":["A","B"],"fromRow":2}}`. For generated files use the exact returned `file`. Select only input columns (they determine empty rows). Omit `toRow` for full sheets. Default: include hidden, skip empty. No raw reads or samples for structure-only.
2. Use `output={"mode":"copy","base":"orders","file":"result.xlsx","writeColumns":["C"],"addSheets":["Totals"]}` or `{"mode":"new","file":"result.xlsx","addSheets":["Totals"]}`. Simple filenames only. Only use overwrite for explicit replacement requests. Check complete columns via checks.requiredPerRow, keys via checks.unique and integer totals via checks.sums.
3. Write synchronous JS without imports, I/O or async. Use original rows, text IDs and safe integers. `ctx.rows(alias)` yields {row,cells,hidden}. `ctx.set(alias,row,column,value)` writes to base only. Values: text, numbers, booleans, null, {date:"YYYY-MM-DD"}, safe {formula:"…"}. Create all declared sheets and append arrays matching headers. Errors stop delivery. To mark errors and continue, use `onRowError:"report"` and `ctx.issue(alias,row,column,"ERROR_CODE")`. Keep values out of errors.

```js
function main(ctx) {
  const amounts = new Map()
  for (const {row,cells} of ctx.rows("orders")) {
    const group = String(cells.A).trim()
    if (!Number.isSafeInteger(cells.B)) throw Error("integer required")
    ctx.set("orders", row, "C", group)
    amounts.set(group, (amounts.get(group) ?? 0) + cells.B)
  }
  ctx.addSheet("Totals", ["Group","Amount"])
  for (const pair of amounts) ctx.append("Totals", pair)
}
```

4. First call `agent-workflow-app_user_skill` with action `load` and the selected Skill name. Use a named action from `excel-actions.json`: `actions=[{"id":"norm","skill":"my-skill","action":"normalize","source":"data","columns":["A","B","C","D"],"unit":"cell","targets":{"E":["A","C"],"F":["B","D"]}}]`. In main use `ctx.result("norm","data",row,"A")`, omitting the column for `unit:"row"`. Compare only ok values. Multi-column cell reports require targets. Missing/errors force 缺失 or 转换失败 there. AW batches and joins by ID. Never run CLI separately. Scalar params become ctx.params. Forward only declared keys via action.parameters. For saved templates use only mode and `template:{skill,bindings:{alias:{attachment_id}},file,params}`. Select all pinned dependencies.
5. Preview with the full plan including `script` even with actions. Only template or plan_id provides existing code. Count labels with `checks.counts={columns:["C"],labels:["yes","no"]}`. Fix preview errors here, without shell or file probes. Review scope, conflicts and losses. `prepared` runs no external program. If clear and authorized, send only `{"mode":"run","plan_id":"…"}`. Report verified file, counts, errors and losses. Never repeat external actions to verify.

## Excel (`agent-workflow-app_create_xlsx`)

- One sheet per subject, with a short name. Give every column a header and a `type` (`text`, `number`, `date`, `percent`, `currency`) so it is formatted; dates as `{ "date": "…" }`, not as text.
- Keep `freeze_header` on for tables longer than a screen.
- For totals and ratios write `{ "formula": "=SUM(B2:B40)" }` rather than numbers you computed, so they stay right when the user edits. Plain text starting with `=` is written as text. References to other workbooks and functions that reach the network are refused.
- **Large tables never go through your output.** To put rows of an attached workbook into a sheet, read its overview (`agent-workflow-app_read_attachment`), find the rows with `agent-workflow-app_query_sheet`, and give the same query as `rows_from`: the app copies every matching row. Look at a few rows with `agent-workflow-app_read_sheet` only to understand the columns.

To change an attached workbook, `agent-workflow-app_edit_xlsx` applies operations in order (set cells, insert or delete rows and columns, add, rename or delete sheets) and saves a new file. Rows and columns are numbered as in the original before your first operation; after an insert or delete, later operations see the new positions.

## What a changed file lost

`edit_xlsx` and `revise_docx` return `lost`: what the new file does not carry over (charts, pictures, pivot tables, headers and footers, comments; formulas whose references no longer match after rows or columns moved). When `lost` is not empty, tell the user in one sentence what is missing and that the original is unchanged. When keeping those parts matters to them, suggest they make the change in Word or Excel themselves.

For focused extraction, structured summaries or verification of an attachment, use `agent-workflow-app_process_document` with the exact attachment and the user's question. Use its source references for quotes and ranges. To publish or revise a version in a document task, use that task's artifact tools.
