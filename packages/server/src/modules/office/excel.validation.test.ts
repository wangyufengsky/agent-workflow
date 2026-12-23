import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCode, excelPlanSchema } from '@aw/shared';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { systemClock } from '../../core/clock.ts';
import { evaluateExcelData } from './excel.evaluate.ts';
import { selectExcelData } from './excel.selection.ts';
import { EXCEL_OUTPUT_FILE, type ExcelWork } from './excel.types.ts';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aw-excel-check-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function save(name: string, rows: ExcelJS.CellValue[][], init?: (sheet: ExcelJS.Worksheet) => void) {
  const book = new ExcelJS.Workbook(),
    sheet = book.addWorksheet('明细');
  sheet.addRows(rows);
  init?.(sheet);
  const file = join(directory, `${name}.xlsx`);
  await book.xlsx.writeFile(file);
  return file;
}
async function readOutput() {
  const out = new ExcelJS.Workbook();
  await out.xlsx.readFile(join(directory, EXCEL_OUTPUT_FILE));
  return out;
}

async function example(
  init?: (sheet: ExcelJS.Worksheet) => void,
  script = 'ctx.set("items",2,"C",12)',
): Promise<ExcelWork> {
  const path = await save(
    'source',
    [
      ['键', '数量', '结果'],
      ['001', 12],
    ],
    init,
  );
  return {
    directory,
    sources: { items: path },
    structureOnly: false,
    plan: excelPlanSchema.parse({
      inputs: { items: { file: 'source.xlsx', sheet: '明细', columns: ['A', 'B'] } },
      output: { mode: 'copy', base: 'items', writeColumns: ['C'], file: 'output.xlsx' },
      checks: { requiredPerRow: ['C'], unique: [{ source: 'items', columns: ['A'] }] },
      script: `function main(ctx){${script}}`,
    }),
  };
}
async function evaluate(work: ExcelWork, preview = false) {
  const selection = await selectExcelData(work, systemClock);
  return evaluateExcelData(work, selection, preview, systemClock);
}
async function refused(work: ExcelWork, reason: string) {
  await expect(evaluate(work)).rejects.toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining(reason),
  });
  await expect(stat(join(directory, EXCEL_OUTPUT_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
}

it('按主键比对两个文件，展开 JSON 数组并写到三个全新工作表', async () => {
  const old = await save('old', [
    ['编号', '详情'],
    ['001', '[1,2]'],
    ['1', '[]'],
    ['002', '[2]'],
  ]);
  const fresh = await save('new', [
    ['编号', '详情'],
    ['001', '[1,4]'],
    ['1', '[]'],
    ['003', '[8,9]'],
  ]);
  const input = { sheet: '明细', columns: ['A', 'B'] };
  const plan = excelPlanSchema.parse({
    inputs: { old: { ...input, file: 'old.xlsx' }, fresh: { ...input, file: 'new.xlsx' } },
    output: { mode: 'new', file: 'diff.xlsx', addSheets: ['新增', '删除', '修改'] },
    checks: { unique: ['old', 'fresh'].map((source) => ({ source, columns: ['A'] })) },
    params: { factor: 10 },
    script: `function main(ctx){
   for(const name of ['新增','删除','修改'])ctx.addSheet(name,['ID','值'])
   const source=new Map(ctx.rows('old').map(({cells})=>[cells.A,cells.B]))
   for(const {cells:{A,B}} of ctx.rows('fresh')){
    if(source.get(A)!==B)for(const n of JSON.parse(B))ctx.append(source.has(A)?'修改':'新增',[A,n*ctx.params.factor])
    source.delete(A)
   }
   for(const [key,raw] of source)for(const n of JSON.parse(raw))ctx.append('删除',[key,n*ctx.params.factor])
  }`,
  });
  const result = await evaluate({ plan, directory, sources: { old, fresh }, structureOnly: false });
  expect(result.written).toBe(16);
  const out = await readOutput();
  const rows = out.worksheets.map((sheet) =>
    sheet
      .getSheetValues()
      .slice(2)
      .map((_, i) => [sheet.getCell(`A${i + 2}`).value, sheet.getCell(`B${i + 2}`).value]),
  );
  expect(rows).toEqual([
    [
      ['003', 80],
      ['003', 90],
    ],
    [['002', 20]],
    [
      ['001', 10],
      ['001', 40],
    ],
  ]);
});

it('显式处理空行、排除隐藏行，按 Excel 原行号写入文本，保留前导等号', async () => {
  const work = await example((sheet) => {
    sheet.getRow(2).hidden = true;
    sheet.getCell('B4').value = 4;
    // 有高度的隐藏空行保留在 xlsx 内，但不会出现在非空单元格的列表中。
    sheet.getRow(5).hidden = true;
    sheet.getRow(5).height = 18;
    sheet.getCell('B6').value = 6;
  }, 'for(const {row,cells} of ctx.rows("items"))ctx.set("items",row,"C",cells.B===null?"=1+1":cells.B)');
  const spec = work.plan.inputs.items;
  if (!spec) throw new Error('Missing input');
  spec.skipEmpty = false;
  spec.includeHidden = false;
  work.plan.checks.unique = [];
  work.plan.checks.rowCount = { items: 3 };
  const before = await readFile(join(directory, 'source.xlsx'));
  expect(await evaluate(work)).toMatchObject({ written: 3 });
  const sheet = (await readOutput()).worksheets[0];
  expect([2, 3, 4, 5, 6].map((row) => sheet?.getCell(`C${row}`).value)).toEqual([null, '=1+1', 4, null, 6]);
  expect(sheet?.getRow(5).hidden).toBe(true);
  expect(sheet?.getCell('C3').type).toBe(ExcelJS.ValueType.String);
  expect(await readFile(join(directory, 'source.xlsx'))).toEqual(before);
});

it('试算展示冲突但不落盘，普通执行拒绝覆盖，明确授权才覆盖副本', async () => {
  const work = await example((sheet) => {
    sheet.getCell('C2').value = '已有';
  });
  const selection = await selectExcelData(work, systemClock);
  expect(selection.inputs).toMatchObject([{ occupied: 1 }]);
  const run = (preview: boolean) => evaluateExcelData(work, selection, preview, systemClock);
  expect((await run(true)).samples).toMatchObject([{ cell: 'C2', before: '已有', after: '12' }]);
  await expect(run(false)).rejects.toThrow('Nonempty target');
  await expect(stat(join(directory, EXCEL_OUTPUT_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  work.plan.output.overwrite = true;
  await run(false);
  expect((await readOutput()).worksheets[0]?.getCell('C2').value).toBe(12);
});

it.each([
  ['合并区域', (s: ExcelJS.Worksheet) => s.mergeCells('B2:C2'), 'covered merged'],
  [
    '缺少公式结果',
    (s: ExcelJS.Worksheet) => {
      s.getCell('B2').value = { formula: '1+1' };
    },
    'cached formula',
  ],
  [
    '无法精确表示的整数',
    (s: ExcelJS.Worksheet) => {
      s.getCell('A2').value = 2 ** 54;
    },
    'Unsafe integer',
  ],
  [
    '重复键',
    (s: ExcelJS.Worksheet) => {
      s.addRow(['001', 10]);
    },
    'duplicate key',
  ],
] as const)('拒绝%s及不完整输出', async (_, init, reason) => {
  await refused(await example(init), reason);
});

it.each([
  ['ctx.set("items",3,"C",1)', 'outside'],
  ['ctx.set("items",2,"A","")', 'outside'],
  ['ctx.set("items",2,"C",1);ctx.set("items",2,"C",2)', 'Duplicate'],
  ['ctx.set("items",2,"C","")', 'Missing required'],
  ['ctx.set("items",2,"C",{date:"2024-02-30"})', 'Invalid ctx.set'],
  ['ctx.set("items",2,"C",{formula:\'WEBSERVICE("https://example.invalid")\'})', 'Invalid ctx.set'],
  ['ctx.set("items",2,"C",{date:"2024-02-29",formula:"1+1"})', 'Invalid ctx.set'],
  ['ctx.set("items",2,"C","x".repeat(32768))', 'Invalid ctx.set'],
  ['ctx.set("items",2,"C",2**54)', 'Invalid ctx.set'],
])('独立核验拒绝越界、遗漏、重复和非法值 %#', async (code, reason) => {
  await refused(await example(undefined, code), reason);
});

it('核对失败的汇总表不会发布', async () => {
  const work = await example(
    undefined,
    'ctx.set("items",2,"C",12);ctx.addSheet("汇总",["数量"]);ctx.append("汇总",[11])',
  );
  work.plan.output.addSheets = ['汇总'];
  work.plan.checks.sums = [{ source: 'items', column: 'B', sheet: '汇总', outputColumn: 'A' }];
  await refused(work, 'does not reconcile');
});

it('外部动作执行前检查必填位置的已有值', async () => {
  const work = await example((sheet) => {
    sheet.getCell('C2').value = '已填写';
  });
  work.plan.actions.push({
    id: 'normalize',
    source: 'items',
    skill: 'case-decoder',
    action: 'normalize',
    unit: 'cell',
    columns: ['A'],
  });
  await expect(selectExcelData(work, systemClock)).rejects.toThrow('Nonempty target');
});

it('模型脚本在使用动作结果前引用了循环外的行号，审批和批次执行前即拒绝', async () => {
  const work = await example(
    undefined,
    'for(const {row} of ctx.rows("items"))mark();function mark(){ctx.set("items",2,"C",ctx.result("norm","items",row,"A").value)}',
  );
  work.plan.actions.push({
    id: 'norm',
    source: 'items',
    skill: 'case-decoder',
    action: 'normalize',
    unit: 'cell',
    columns: ['A'],
  });
  await expect(selectExcelData(work, systemClock)).rejects.toThrow('before the first ctx.result');
});

it('按格转换后分列报告异常必须显式绑定依赖，避免单格失败污染同一行的其他结论', async () => {
  const work = await example(
    undefined,
    'for(const {row} of ctx.rows("items")){for(const [from,to] of [["A","C"],["B","D"]])ctx.set("items",row,to,ctx.result("normalize","items",row,from).value)}',
  );
  work.plan.output.writeColumns = ['C', 'D'];
  work.plan.checks.requiredPerRow = ['C', 'D'];
  work.plan.onRowError = 'report';
  work.plan.actions = [
    { id: 'normalize', source: 'items', skill: 'case-decoder', action: 'normalize', unit: 'cell', columns: ['A', 'B'] },
  ];
  await expect(selectExcelData(work, systemClock)).rejects.toThrow('targets');
});
