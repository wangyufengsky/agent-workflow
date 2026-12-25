import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantPage,
  createConversationOp,
  createSkillOp,
  createTaskOp,
  ErrorCode,
  EXCEL_ACTIONS_FILE,
  EXCEL_TEMPLATE_FILE,
  excelScriptOutputSchema,
  getTaskOp,
  McpToolName,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  reviseTaskArtifactOp,
  ServerEventType,
  sendAssistantMessageOp,
  setProjectSkillBindingOp,
  setTaskPermissionModeOp,
  startTaskOp,
  TaskStatus,
  TranscriptEntryKind,
  updateSkillOp,
} from '@aw/shared';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { downloadExcel, skillFile } from '../../../test/helpers/excel.ts';
import { setupExcelAction } from '../../../test/helpers/excel-action.ts';
import { addProject, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());
const tool = McpToolName.RunExcelScript;

it('只试算依赖和范围，一次审批后按 ID 回填倒序结果，空缺及转换失败不允许误报成功', async () => {
  const { id, send, ask, plan, idle, secret } = await setupExcelAction(t);
  const { script: _body, ...withoutScript } = plan;
  t.fake.enqueue(
    script()
      .callDeferredTool(tool, { ...withoutScript, mode: 'preview' })
      .callDeferredTool(tool, { ...plan, onRowError: 'stop', mode: 'run' })
      .callDeferredTool(tool, plan),
  );
  const prepared = idle();
  await send();
  await prepared;
  expect(t.fake.toolCalls.at(-3)?.result).toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining('function main(ctx)'),
    details: { issues: [{ path: ['script'] }] },
  });
  expect(t.fake.toolCalls.at(-2)?.result).toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining('External actions have not run'),
  });
  const preview = excelScriptOutputSchema.parse(t.fake.toolCalls.at(-1)?.result);
  expect(preview).toMatchObject({ status: 'prepared', written: 0, actions: [{ records: 11, version: 1 }] });
  expect(t.app.services.assistant.files(id)).toEqual([]);
  const approval = await ask({ mode: 'run', plan_id: preview.plan_id });
  const scope = approval.patterns.join(' ');
  for (const part of [
    'case-decoder',
    'v1',
    'normalize',
    'scripts/case.cjs',
    '数据.xlsx',
    'A, B, C, D',
    '11',
    '核对.xlsx',
  ])
    expect(scope).toContain(part);
  const done = idle();
  await t.call(replyAssistantPermissionOp, { id, permissionId: approval.permissionId, reply: PermissionDecision.Once });
  expect((await done).excelProgress).toBeUndefined();
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({
    status: 'with_issues',
    written: 6,
    counts: [
      {
        column: 'E',
        labels: [
          { label: '一致', count: 1 },
          { label: '差异', count: 1 },
          { label: '缺失', count: 0 },
        ],
        other: 1,
      },
      {
        column: 'F',
        labels: [
          { label: '一致', count: 2 },
          { label: '差异', count: 0 },
          { label: '缺失', count: 1 },
        ],
        other: 0,
      },
    ],
    issues: 2,
    issueSamples: [
      { column: 'E', row: 5, code: 'CONVERSION_ERROR', causes: ['A'] },
      { column: 'F', row: 5, code: 'MISSING', causes: ['D'] },
    ],
    actions: [{ records: 11, missing: 1, errors: 1, batches: 1 }],
  });
  const output = t.app.services.assistant.files(id);
  expect(output).toMatchObject([{ path: '@local-excel/核对.xlsx' }]);
  const book = await downloadExcel(t, id, '@local-excel/核对.xlsx');
  const sheet = book.worksheets[0];
  expect(['E2', 'F2', 'E3', 'F3', 'E4', 'F4', 'E5', 'F5'].map((c) => sheet?.getCell(c).value)).toEqual([
    '一致',
    '一致',
    null,
    null,
    '差异',
    '一致',
    '转换失败',
    '缺失',
  ]);
  expect(sheet?.getRow(4).hidden).toBe(true);
  expect(
    JSON.stringify([scope, t.fake.prompts, t.fake.toolCalls, t.app.services.assistant.transcript(id, 0)]),
  ).not.toContain(secret);
});

it('文档任务执行节点通过同一 Skill 发布首版，按批注从当前版本重算，保留两份副本且不传本机引文', async () => {
  const { plan, skill, attachment_id, secret } = await setupExcelAction(t);
  const { project } = await addProject(t);
  await t.call(setProjectSkillBindingOp, {
    projectId: project.id,
    workflowKey: ARTIFACT_WORKFLOW_KEY,
    skillIds: [skill.id],
  });
  const { body: task } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, ARTIFACT_WORKFLOW_KEY),
    requirement: '核对',
    attachmentIds: [attachment_id],
    start: false,
  });
  await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(
    script()
      .callTool(tool, { ...plan, mode: 'run' })
      .callTool('submit_result', { summary: '检查完成' }),
    { title: '生成首版产物' },
  );
  const review = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await review;
  const versions = async () => (await t.call(getTaskOp, { id: task.id })).body.artifact?.versions;
  const first = (await versions())?.[0];
  if (!first) throw new Error('Expected initial workbook');
  expect(first.excel).toMatchObject({ written: 6, issues: 2, actions: [{ records: 11, version: 1 }] });
  t.fake.enqueue(
    script()
      .callTool('read_task_artifact', { sheet: '数据' })
      .callTool(tool, {
        mode: 'run',
        inputs: { a: { file: first.name, sheet: '数据', columns: ['E'], fromRow: 4, toRow: 4 } },
        output: { mode: 'copy', base: 'a', writeColumns: ['E'], file: first.name, overwrite: true },
        script: 'function main(ctx){for(const r of ctx.rows("a"))ctx.set("a",r.row,"E",r.cells.E+"已复核")}',
      })
      .callTool('submit_result', { summary: '已复核' }),
    { title: '产物修改 1' },
  );
  const revised = taskReaches(t, TaskStatus.Review);
  const res = await t.call(reviseTaskArtifactOp, {
    id: task.id,
    versionId: first.id,
    notes: [{ anchor: { kind: 'cells', sheet: '数据', range: 'E4' }, quote: secret, note: '标记复核' }],
  });
  expect(res.status).toBe(200);
  await revised;
  const current = await versions();
  expect(current).toMatchObject([
    { id: first.id },
    { number: 2, name: first.name, excel: { written: 1, structureOnly: true } },
  ]);
  const results = [];
  for (const version of current ?? []) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(t.app.services.tasks.artifacts.fileOf(task.id, version.id));
    results.push(book.worksheets[0]?.getCell('E4').value);
  }
  expect(results).toEqual(['差异', '差异已复核']);
  expect(t.fake.toolCalls.find((c) => c.name === 'read_task_artifact')?.result).toMatchObject({
    code: ErrorCode.McpToolNotAllowed,
  });
  expect(JSON.stringify([t.fake.prompts, t.fake.toolCalls])).not.toContain(secret);
}, 60_000);

it('单条标准流动作只收声明列和显式参数，模板重绑参数并锁定依赖版本', async () => {
  const { skill, attachment_id, plan, source, name } = await setupExcelAction(t);
  const command = {
    name: 'normalize',
    entry: 'scripts/case.cjs',
    interpreter: 'node',
    io: 'stdio',
    mode: 'single',
    parameters: { label: 'string' },
  };
  const cli = `
  const input=require('node:fs').readFileSync(0,'utf8').trimEnd();
  if(input.includes('\\n'))process.exit(2);
  const {id,value}=JSON.parse(input);
  const options=JSON.parse(process.env.AW_ACTION_OPTIONS);
  if(Object.keys(options).join(',')!=='label'||Object.keys(value).join(',')!=='A,C')process.exit(3);
  console.log(JSON.stringify({id,status:'ok',value:options.label+String(value.A===value.C)}))
 `;
  const packageFiles = [
    skillFile(EXCEL_ACTIONS_FILE, JSON.stringify({ actions: [command] })),
    skillFile(command.entry, cli),
  ];
  const version = await t.call(updateSkillOp, { id: skill.id, source, files: packageFiles });
  expect(version.body.version).toBe(2);
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  async function run(input: Record<string, unknown>, extra: string[] = []) {
    const end = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    t.fake.enqueue(script().callDeferredTool(tool, { ...input, mode: 'run' }));
    await t.call(sendAssistantMessageOp, {
      id,
      skillIds: [skill.id, ...extra],
      attachmentIds: [attachment_id],
      text: '处理',
      context: { page: AssistantPage.Home, params: {} },
    });
    await end;
    return t.fake.toolCalls.at(-1)?.result;
  }
  const definition = {
    inputs: plan.inputs,
    output: { ...plan.output, writeColumns: ['E'] },
    params: { label: 'first=', scale: 2 },
    actions: [
      {
        id: 'test',
        source: 'cases',
        skill: name,
        action: 'normalize',
        columns: ['A', 'C'],
        unit: 'row',
        parameters: ['label'],
        targets: { E: ['A', 'C'] },
      },
    ],
    checks: { requiredPerRow: ['E'] },
    script:
      'function main(ctx){for(const {row} of ctx.rows("cases"))ctx.set("cases",row,"E",ctx.result("test","cases",row).value+":"+ctx.params.scale)}',
  };
  expect(await run(definition)).toMatchObject({ status: 'completed', actions: [{ version: 2, records: 3 }] });
  expect((await downloadExcel(t, id, '@local-excel/核对.xlsx')).worksheets[0]?.getCell('E2').value).toBe(
    'first=false:2',
  );
  const entry = t.app.services.assistant
    .transcript(id, 0)
    .entries.find((e) => e.kind === TranscriptEntryKind.Attachment);
  const recipe = entry?.data.excel?.template;
  expect(recipe).toMatchObject({ actionVersions: { test: 2 }, parameterTypes: { label: 'string', scale: 'number' } });
  const body = JSON.stringify(recipe);
  expect(body).not.toContain('first=');
  expect(body).not.toContain(attachment_id);
  const { body: saved } = await t.call(createSkillOp, {
    source: '---\nname: apply-check\ndescription: Apply saved check\n---\nUse the saved template.',
    files: [skillFile(EXCEL_TEMPLATE_FILE, body)],
  });
  const template = {
    skill: 'apply-check',
    bindings: { cases: { attachment_id } },
    file: '复用.xlsx',
    params: { label: 'next=', scale: 3 },
  };
  expect(await run({ template: { ...template, params: { label: 'next=', scale: '3' } } }, [saved.id])).toMatchObject({
    code: ErrorCode.ValidationFailed,
  });
  expect(await run({ template }, [saved.id])).toMatchObject({ status: 'completed' });
  expect((await downloadExcel(t, id, '@local-excel/复用.xlsx')).worksheets[0]?.getCell('E4').value).toBe(
    'next=false:3',
  );
  await t.call(updateSkillOp, { id: skill.id, source: `${source} v3`, files: packageFiles });
  expect(await run({ template }, [saved.id])).toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining('version changed'),
  });
  expect(t.app.services.assistant.files(id)).toHaveLength(2);
}, 60_000);
