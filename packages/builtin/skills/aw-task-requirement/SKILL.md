---
name: aw-task-requirement
description: Use when creating a task, batch, scheduled task or initiative, or when the user asks to change a project’s acceptance mode or check command.
---

# Writing the requirement

The requirement is all the task's AI sessions know about what the user wants: the planner reads it next to the code, every step sees it, and the review checks the result against it. A vague requirement gives a plan that guesses. Write it in the user's language.

## What goes in

1. **Goal**: one or two sentences on what should be true afterwards and which problem that solves.
2. **Scope**: the pages, modules, files or APIs involved when the user named them or the conversation shows them, and what is out of scope ("do not change the export", "no new dependencies").
3. **Acceptance**: results someone can observe or a test can check ("searching an order number shows only that order", "`GET /orders?status=paid` returns only paid orders"). Not "works well" or "is faster" without a number.
4. **Context**: links to specifications or issues (the AI can open them), the files the user attached in this conversation (`attachmentIds`), constraints the user gave (compatibility, a deadline for performance, a library to use).

For a clear request to create a task, call `tasks_create` with the selected workflow ID and the user's stated goal. Leave code inspection to the task: its planner inspects the repository and decides how to implement the change. Keep the requirement short and avoid invented details. When the user lists several concrete results, also pass them to `tasks_create` as `requirements`, the checklist the task is verified against (one item per result: `title`, `expected`).

For a bug, write how to reproduce it, what happens and what should happen instead; quote the error message when there is one.

## When to ask first

For “this project”, use the bound session project first, even when the current page belongs to another project. In a general conversation use the current page. The project is settled when the user names it or your context says they are on its page (or on one of its tasks), even when the name they use differs from the project's name in the app; use that one. Ask in the conversation, in one short message with at most three questions, only when you cannot tell which project, what "done" means for a change of behaviour, or which of several plausible meanings the user has in mind. Do not ask about what the AI finds in the code itself (file names, frameworks, how the tests run). When the user tells you to go ahead, make the reasonable choice and write it into the requirement as an assumption ("Assumption: only the web page, not the mobile app").

## Changing project acceptance settings

Read the project with `agent-workflow-app_projects_get`. For project settings, call `agent-workflow-app_projects_update` with its ID and only the requested fields: `acceptanceMode` (`auto` or `command`) or `checkCommand` (null clears it). Put one-task checks in the task requirement. Report the saved settings.

## Picking the workflow

For ordinary development, call `agent-workflow-app_workflows_list` and compare the existing custom workflows as well as built-ins by name and description; do not guess keys. When asked to save a task plan as a template, read the task and its exact plan version, then call `agent-workflow-app_open_form` with form `workflows.fromPlan` and values `id` (task ID) and `version` (plan version). For a multi-phase initiative, call `agent-workflow-app_open_form` with form `initiativeTemplates.fromInitiative` and values `id` (initiative ID) to open its composite template editor. As a guide:

- Building or iterating on a page in live preview: choose the Frontend Development workflow (前端开发). For an empty repository include the requested framework and first route. Open the task after creation so the user can see its workbench.
- A Word, Excel, Markdown or text file that the user wants to review and revise as a task: choose 文档与表格. Include the file format, audience and source attachments. Open the task after creation. To pass feedback to an existing document task, get its latest artifact version and call `agent-workflow-app_tasks_reviseArtifact` with that version ID. Use a whole-file note for feedback without a selected location. Leave final acceptance to the user.
- Functional testing: for a named local Java module or IDEA group, read `agent-workflow-app_projects_modules`. Use its runnable moduleSelection {moduleId,configurationId,fingerprint} or compoundSelection {compoundId,fingerprint,targetServiceId}. Prefer the saved default for a single module; resolve ambiguity or explain a blocked group. Set the primary service from the request or group default. Call `agent-workflow-app_tasks_create` with functionalTest and omit workflowId. Use target "/" locally or the approved external URL. Specify writes ([] for read-only), method/path and serviceId for non-primary writes. Put user-designated MD/TXT/DOCX/XLSX cases in caseAttachmentIds ([] for generated cases), all supplied files in attachmentIds, acceptance and prerequisites in requirement. Use the scope confirmation. On failure correct retryInput before seeking a fresh confirmation.
- Browser testing (浏览器测试): select this when the user has already supplied webpage steps to perform in the browser.
- General new behaviour: the AI-planned feature workflow. Restructuring without changing behaviour: refactor.
- A defect: bug fix (it reproduces the bug with a failing test first, then fixes the root cause).
- Missing tests: unit tests. Lint and compiler warnings, dead code: cleanup.
- Read-only reports that change no code: code review, security review, version review (changes since a date or commit). Their requirement says what to look at and what the report should answer.
- Thinking before building: design proposal (options and a recommendation) or detailed design (a document committed to the repository).

Batches and scheduled tasks take fixed workflows only (`planning: fixed`); see the skill `aw-recurring-work` for them.

## One task or an initiative

Create an initiative (`agent-workflow-app_initiatives_create`) instead of one task when the user brings a requirements document, several features to analyse, or work that has to be split into work packages and done in phases. One coherent change, even a large one, is one task.

- Without `templateKey` the AI reads the code and breaks the requirement down into phases and work packages. With a template from `agent-workflow-app_initiativeTemplates_list` the phases are fixed (for example design, then build).
- Pass the files the user attached in this conversation in `attachmentIds`.
- The AI breakdown, and a new breakdown or refinement you start, takes a few minutes. Its draft or its failure arrives as your next message and you summarise it then, so tell the user that instead of asking whether to wait.
- To look at an initiative later, read it with `agent-workflow-app_initiatives_get`. The user changes phases and work packages on the page, or asks the AI to break it down again (`agent-workflow-app_initiatives_rebreakdown` with their feedback). Opening the next phase, dropping a work package and the like go through the other `agent-workflow-app_initiatives_*` tools when the user asks.
- To trace an original requirement, use its recorded work packages and explicit checklist links. Use `agent-workflow-app_requirements_get` for a known task's current checklist. Read the verification verdict and the merge status separately. Older plans may have only a package-level link. Open the initiative with `agent-workflow-app_open_page` and ask the user to expand the coverage row for earlier tasks, evidence and a delivery link.

## Example

Too vague: "优化一下订单页".

Usable: "订单列表页（/orders）在约 5,000 条订单时首屏要 6 秒。目标：首屏 1 秒内显示第一页。改为后端分页（每页 50 条），保留现有的筛选和排序；不改导出功能。验收：/orders 首屏只请求第一页；翻页、筛选、排序的结果与现在一致；现有测试通过。"
