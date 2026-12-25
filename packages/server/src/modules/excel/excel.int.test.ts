import { readdir, readFile, writeFile } from 'node:fs/promises';
import {
  AssistantPage,
  createConversationOp,
  createSkillOp,
  ErrorCode,
  EXCEL_TEMPLATE_FILE,
  ExcelVisibility,
  excelScriptOutputSchema,
  listAssistantFilesOp,
  McpToolName,
  ServerEventType,
  sendAssistantMessageOp,
  setExcelVisibilityOp,
  TranscriptEntryKind,
} from '@aw/shared';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { downloadExcel, skillFile, uploadExcel } from '../../../test/helpers/excel.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());
const tool = McpToolName.RunExcelScript;
const secret = 'private-007';
const heading = 'private-heading';
function orders() {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('订单');
  sheet.addRow([heading, '金额', '地区']);
  sheet.addRow([secret, 120]);
  sheet.addRow([null, null, '保留']);
  sheet.addRow(['001', 80]);
  sheet.addRow([secret, -20]);
  sheet.getRow(5).hidden = true;
  sheet.getCell('A2').font = { bold: true };
  const customers = book.addWorksheet('客户');
  customers.addRows([
    ['客户号', '地区'],
    [secret, '北区'],
    ['001', '南区'],
  ]);
  const other = book.addWorksheet('说明', { state: 'hidden' });
  other.mergeCells('A1:C1');
  other.getCell('A1').value = '说明文字';
  other.getCell('B2').value = { formula: '1+2', result: 3 };
  return book;
}
const plan = (attachment_id: string) => ({
  inputs: {
    orders: { attachment_id, sheet: '订单', columns: ['A', 'B'] },
    customers: { attachment_id, sheet: '客户', columns: ['A', 'B'] },
  },
  output: { mode: 'copy', base: 'orders', writeColumns: ['C'], addSheets: ['汇总'], file: '结果.xlsx' },
  checks: {
    unique: [{ source: 'customers', columns: ['A'] }],
    requiredPerRow: ['C'],
    rowCount: { orders: 3 },
    sums: [{ source: 'orders', column: 'B', sheet: '汇总', outputColumn: 'B' }],
  },
  script: `function main(ctx){
    const map=new Map(ctx.rows("customers").map(({cells})=>[cells.A,cells.B]))
    const total=new Map()
    for(const {row,cells} of ctx.rows("orders")){
      const region=map.get(cells.A)
      ctx.set("orders",row,"C",region)
      total.set(region,(total.get(region)??0)+cells.B)
    }
    ctx.addSheet("汇总",["地区","金额"])
    for(const pair of total)ctx.append("汇总",pair)
  }`,
});
async function turn(id: string, run: ReturnType<typeof script>, attachmentIds: string[] = [], skillIds: string[] = []) {
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  t.fake.enqueue(run);
  await t.call(sendAssistantMessageOp, {
    id,
    context: { page: AssistantPage.Home, params: {} },
    text: '处理表格',
    attachmentIds,
    skillIds,
  });
  await done;
  return t.fake.toolCalls.at(-1)?.result;
}
const files = async (id: string) => (await t.call(listAssistantFilesOp, { id })).body.items.map((f) => f.path);

it('跨表关联由宿主核对唯一键、数量和整数金额，试算不发布，按预览计划写出副本并独立下载核验', async () => {
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  const input = await uploadExcel(t, orders());
  const preview = await turn(id, script().callDeferredTool(tool, plan(input.id)), [input.id]);
  expect(preview).toMatchObject({
    status: 'preview',
    inputs: [{ source: 'orders', rows: 3, hidden: 1, occupied: 0 }, { rows: 2 }],
    written: 9,
    samples: [
      { cell: 'C2', after: '北区' },
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    ],
  });
  expect(await files(id)).toEqual([]);
  const resume = { mode: 'run', plan_id: excelScriptOutputSchema.parse(preview).plan_id };
  const { body: other } = await t.call(createConversationOp, {});
  expect(await turn(other.id, script().callDeferredTool(tool, resume))).toMatchObject({
    code: ErrorCode.ValidationFailed,
  });
  expect(await turn(id, script().callDeferredTool(tool, resume))).toMatchObject({
    status: 'completed',
    written: 9,
    addedSheets: [{ name: '汇总', rows: 2 }],
  });
  expect(await files(id)).toEqual(['结果.xlsx']);
  const out = await downloadExcel(t, id, '结果.xlsx');
  expect(out.worksheets.map((w) => w.name)).toEqual(['订单', '客户', '说明', '汇总']);
  const detail = out.worksheets[0];
  expect([2, 3, 4, 5].map((r) => detail?.getCell(`C${r}`).value)).toEqual(['北区', '保留', '南区', '北区']);
  expect(detail?.getCell('A2').font.bold).toBe(true);
  expect(detail?.getRow(5).hidden).toBe(true);
  expect(out.worksheets[2]?.state).toBe('hidden');
  expect(out.worksheets[2]?.getCell('B1').master.address).toBe('A1');
  expect(out.worksheets[2]?.getCell('B2').formula).toBe('1+2');
  expect(['A2', 'B2', 'A3', 'B3'].map((c) => out.worksheets[3]?.getCell(c).value)).toEqual(['北区', 100, '南区', 80]);
  expect((await readFile(t.app.services.attachments.excelSource(input.id).path)).equals(input.bytes)).toBe(true);
  expect(await turn(id, script().callDeferredTool(tool, resume))).toMatchObject({ code: ErrorCode.ValidationFailed });
});

it.each([ExcelVisibility.Structure, ExcelVisibility.Headers])(
  '首轮 %s、生效后不可降级、旧读表与派生文件都不回传原始内容',
  async (visibility) => {
    const {
      body: { id },
    } = await t.call(createConversationOp, {});
    const { id: attachment_id } = await uploadExcel(t, orders(), visibility);
    const result = await turn(
      id,
      script()
        .callAppTool('read_attachment', { attachment_id })
        .callDeferredTool('read_sheet', { attachment_id, sheet: '订单' })
        .callDeferredTool('query_sheet', { attachment_id, sheet: '订单' })
        .callDeferredTool(tool, { ...plan(attachment_id), mode: 'run' }),
      [attachment_id],
    );
    expect(t.fake.toolCalls.slice(0, 3).map((c) => c.result)).toMatchObject(
      Array(3).fill({ code: ErrorCode.McpToolNotAllowed }),
    );
    expect(result).toMatchObject({ status: 'completed', structureOnly: true, file: '@local-excel/结果.xlsx' });
    expect(result).not.toHaveProperty('samples');
    const prompt = JSON.stringify(t.fake.prompts);
    expect(prompt).toContain('structure_only');
    expect(prompt.includes(heading)).toBe(visibility === ExcelVisibility.Headers);
    expect(
      (await t.call(setExcelVisibilityOp, { id: attachment_id, visibility: ExcelVisibility.Standard })).status,
    ).toBe(400);
    expect(await readdir(t.app.services.assistant.filesDir(id))).toEqual([]);
    const file = '@local-excel/结果.xlsx';
    expect((await downloadExcel(t, id, file)).worksheets[0]?.getCell('A2').value).toBe(secret);
    const repeat = await turn(
      id,
      script()
        .callDeferredTool('edit_xlsx', {
          source: { file },
          file: '旧版.xlsx',
          operations: [{ op: 'set_cells', sheet: '订单', start: 'C2', values: [['A']] }],
        })
        .callDeferredTool(tool, {
          mode: 'run',
          inputs: { a: { file, sheet: '订单', columns: ['A'] } },
          output: { mode: 'new', file: '结果.xlsx', addSheets: ['数据'] },
          script:
            'function main(ctx){ctx.addSheet("数据",["客户号"]);for(const r of ctx.rows("a")){ctx.append("数据",[r.cells.A]);ctx.issue("a",r.row,"A",r.cells.A)}}',
          onRowError: 'report',
        }),
    );
    expect(t.fake.toolCalls.at(-2)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
    expect(repeat).toMatchObject({
      status: 'with_issues',
      issues: 3,
      structureOnly: true,
      file: '@local-excel/结果 (2).xlsx',
    });
    expect(JSON.stringify([t.fake.prompts, t.fake.toolCalls])).not.toContain(secret);
    expect(await files(id)).toHaveLength(2);
  },
);

it('将成功记录作为 Skill 换表复用，校验表头并拒绝过期的输入副本', async () => {
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  const initial = orders();
  const base = initial.getWorksheet('订单');
  if (!base) throw new Error('Missing input sheet');
  base.getCell('C2').value = '已确认替换';
  const original = await uploadExcel(t, initial);
  const first = plan(original.id);
  expect(
    await turn(
      id,
      script().callDeferredTool(tool, { ...first, output: { ...first.output, overwrite: true }, mode: 'run' }),
      [original.id],
    ),
  ).toMatchObject({ status: 'completed' });
  const entry = t.app.services.assistant
    .transcript(id, 0)
    .entries.find((e) => e.kind === TranscriptEntryKind.Attachment);
  if (!entry?.data.excel) throw new Error('Missing Excel receipt');
  const saved = entry.data.excel.template;
  expect(saved.output.overwrite).toBe(false);
  // 即使编辑或导入的模板夹带上次的覆盖选项，换表也要由当前请求重新声明。
  const body = JSON.stringify({ ...saved, output: { ...saved.output, overwrite: true } });
  for (const unexpected of [secret, heading, original.id, '结果.xlsx']) expect(body).not.toContain(unexpected);
  const { body: skill } = await t.call(createSkillOp, {
    source: '---\nname: sum-orders\ndescription: Sum orders\n---\nUse my saved template.',
    files: [skillFile(EXCEL_TEMPLATE_FILE, body)],
  });
  const next = orders();
  const detail = next.worksheets[0];
  if (!detail) throw new Error('Missing sheet');
  detail.getCell('B2').value = 150;
  detail.getCell('C2').value = '要保留的原文';
  const second = await uploadExcel(t, next);
  const template = (attachment_id: string) => ({
    template: {
      skill: 'sum-orders',
      bindings: { orders: { attachment_id }, customers: { attachment_id } },
      file: '重算.xlsx',
    },
    mode: 'run',
  });
  const unconfirmed = template(second.id);
  expect(await turn(id, script().callDeferredTool(tool, unconfirmed), [second.id], [skill.id])).toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining('Nonempty target C2'),
  });
  expect(await files(id)).toEqual(['结果.xlsx']);
  const binding = { ...unconfirmed, template: { ...unconfirmed.template, overwrite: true } };
  const previewed = await turn(
    id,
    script().callDeferredTool(tool, { ...binding, mode: 'preview' }),
    [second.id],
    [skill.id],
  );
  const resume = { ...binding, plan_id: excelScriptOutputSchema.parse(previewed).plan_id };
  expect(
    await turn(
      id,
      script().callDeferredTool(tool, { ...resume, template: { ...binding.template, file: '换文件.xlsx' } }),
      [],
      [skill.id],
    ),
  ).toMatchObject({ code: ErrorCode.ValidationFailed });
  expect(await turn(id, script().callDeferredTool(tool, resume), [], [skill.id])).toMatchObject({
    status: 'completed',
  });
  expect((await downloadExcel(t, id, '重算.xlsx')).worksheets[3]?.getCell('B2').value).toBe(130);
  detail.getCell('B1').value = '数量';
  const changed = await uploadExcel(t, next);
  expect(await turn(id, script().callDeferredTool(tool, template(changed.id)), [changed.id], [skill.id])).toMatchObject(
    {
      code: ErrorCode.ValidationFailed,
      message: expect.stringContaining('headers'),
    },
  );
  const preview = await turn(
    id,
    script().callDeferredTool(tool, {
      inputs: { data: { file: '重算.xlsx', sheet: '汇总', columns: ['A', 'B'] } },
      output: { mode: 'new', addSheets: ['复本'], file: '对照.xlsx' },
      script:
        'function main(ctx){ctx.addSheet("复本",["区域"]);for (const r of ctx.rows("data"))ctx.append("复本",[r.cells.A])}',
    }),
  );
  await writeFile(t.app.services.assistant.fileOf(id, '重算.xlsx'), changed.bytes);
  expect(
    await turn(
      id,
      script().callDeferredTool(tool, { mode: 'run', plan_id: excelScriptOutputSchema.parse(preview).plan_id }),
    ),
  ).toMatchObject({ code: ErrorCode.ValidationFailed, message: expect.stringContaining('changed') });
  expect(await files(id)).toHaveLength(2);
});
