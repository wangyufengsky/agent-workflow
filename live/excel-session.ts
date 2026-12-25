import { readFile, writeFile } from 'node:fs/promises';
import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantPage,
  createConversationOp,
  createTaskOp,
  ExcelVisibility,
  getTaskOp,
  InboxKind,
  InboxStatus,
  MCP_ASSISTANT_TOOL_PREFIX,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  resolveInboxOp,
  ServerEventType,
  SKILL_PERMISSION,
  sendAssistantMessageOp,
  setProjectSkillBindingOp,
  setTaskPermissionModeOp,
  TaskStatus,
} from '@aw/shared';
import { expect } from 'vitest';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { downloadExcel, uploadExcel } from '../packages/server/test/helpers/excel.ts';
import { compareRequest, messageWorkbook, syntheticMarker } from '../packages/server/test/helpers/excel-skill.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { addProject, workflowId } from '../packages/server/test/helpers/tasks.ts';

function safeAction(permission: string, scope: string) {
  return (
    permission === SKILL_PERMISSION &&
    !scope.includes(syntheticMarker) &&
    [
      'message-normalizer',
      'v1',
      'normalize',
      'scripts/convert.py',
      'java',
      'lib/convert.jar',
      '报文',
      '处理范围',
    ].every((piece) => scope.includes(piece))
  );
}
export const reports = new URL('reports/excel-script/', import.meta.url);

/** 走真实消息、权限、工具与交付。只批准测试包的一个具名动作，不向模型预置代码。 */
export async function processWorkbook(
  t: TestApp,
  label: string,
  text: string,
  attachmentIds: string[],
  skillIds: string[] = [],
) {
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const approvals = new Map<string, boolean>();
  const next = () =>
    waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && (!c.busy || c.pendingPermissions.some((p) => !approvals.has(p.permissionId))),
      8 * 60_000,
    );
  const start = next();
  await t.call(sendAssistantMessageOp, {
    id,
    text,
    attachmentIds,
    skillIds,
    context: { page: AssistantPage.Home, params: {} },
  });
  let state = await start;
  while (state.busy) {
    const request = state.pendingPermissions.find((p) => !approvals.has(p.permissionId));
    if (!request) throw new Error('Unexpected approval state');
    const scope = request.patterns.join(' ');
    const approve = skillIds.length > 0 && approvals.size === 0 && safeAction(request.permission, scope);
    expect(scope).not.toContain(syntheticMarker);
    approvals.set(request.permissionId, approve);
    const done = next();
    await t.call(replyAssistantPermissionOp, {
      id,
      permissionId: request.permissionId,
      reply: approve ? PermissionDecision.Once : PermissionDecision.Reject,
    });
    state = await done;
  }
  let page = t.app.services.assistant.transcript(id, 0);
  const entries = page.entries;
  while (page.hasMore) {
    page = t.app.services.assistant.transcript(id, page.lastSeq);
    entries.push(...page.entries);
  }
  const tools = entries.flatMap((e) => (e.kind === 'tool_call' ? [e.data.tool] : []));
  const errors = entries.flatMap((e) => (e.kind === 'error' ? [e.data.code] : []));
  const failures = entries.flatMap((e) => (e.kind === 'tool_result' && e.data.status === 'error' ? [e.data.tool] : []));
  const files = entries.flatMap((e) => (e.kind === 'attachment' ? [e.data] : []));
  const result = files.at(-1);
  const receipt = result?.excel;
  const report = {
    model: TEST_MODEL,
    tools,
    errors,
    failures,
    approvals: approvals.size,
    accepted: [...approvals.values()].filter(Boolean).length,
    files: files.map((f) => f.path),
    receipt,
  };
  await writeFile(new URL(`${label}.json`, reports), JSON.stringify(report, null, 2));
  expect(errors).toEqual([]);
  expect(tools).toContain(`${MCP_ASSISTANT_TOOL_PREFIX}run_excel_script`);
  expect(JSON.stringify(entries)).not.toContain(syntheticMarker);
  expect(files).toHaveLength(1);
  if (!result || !receipt) throw new Error(`No verified Excel output. Tools: ${tools.join(', ')}`);
  expect(receipt.template.script).toContain('main');
  expect(receipt.structureOnly).toBe(true);
  expect([...approvals.values()]).toEqual(skillIds.length > 0 ? [true] : []);
  const book = await downloadExcel(t, id, result.path);
  await writeFile(new URL(`${label}.xlsx`, reports), await readFile(t.app.services.assistant.fileOf(id, result.path)));
  return { book, receipt };
}

/** 在独立的测试项目绑定示例包，只允许覆盖当前合成批次的一次动作。 */
export async function createExcelTask(t: TestApp, skillId: string) {
  const { project } = await addProject(t);
  const binding = await t.call(setProjectSkillBindingOp, {
    projectId: project.id,
    workflowKey: ARTIFACT_WORKFLOW_KEY,
    skillIds: [skillId],
  });
  expect(binding.status).toBe(200);
  const { book: source, expected, records } = messageWorkbook(11);
  const attachment = await uploadExcel(t, source, ExcelVisibility.Structure, '报文.xlsx');
  const { body: task, status } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, ARTIFACT_WORKFLOW_KEY),
    requirement: compareRequest,
    attachmentIds: [attachment.id],
    start: false,
  });
  expect(status).toBe(201);
  expect((await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: PermissionMode.Ask })).status).toBe(200);

  return { task, expected, records, ...taskReview(t, task.id, records) };
}

function taskReview(t: TestApp, taskId: string, records: number) {
  const approvals = new Map<string, boolean>();
  const pending: Promise<unknown>[] = [];
  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.InboxUpdated) return;
    const { item } = event.data;
    if (
      item.status !== InboxStatus.Open ||
      item.taskId !== taskId ||
      item.kind !== InboxKind.Permission ||
      approvals.has(item.id)
    )
      return;
    const scope = item.payload.patterns.join(' ');
    const approve = !approvals.size && safeAction(item.payload.permission, scope) && scope.includes(`${records} 条`);
    approvals.set(item.id, approve);
    pending.push(
      t.call(resolveInboxOp, {
        id: item.id,
        response: { decision: approve ? PermissionDecision.Once : PermissionDecision.Reject },
      }),
    );
  });
  const settled = () =>
    waitForEvent(
      t.app.events,
      ServerEventType.TaskUpdated,
      (e) =>
        e.id === taskId && [TaskStatus.Review, TaskStatus.Failed, TaskStatus.Cancelled].some((s) => s === e.status),
      8 * 60_000,
    );
  const versions = async () => (await t.call(getTaskOp, { id: taskId })).body.artifact?.versions ?? [];

  return {
    settled,
    versions,
    approvals,
    async close() {
      unsubscribe();
      await Promise.all(pending);
    },
  };
}
