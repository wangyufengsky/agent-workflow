import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttachmentFormat,
  columnNumber,
  EXCEL_SCRIPT,
  type ExcelInputStats,
  type ExcelPlan,
  OFFICE_CELLS_MAX,
  OFFICE_WRITE_CELLS_MAX,
} from '@aw/shared';
import ExcelJS from 'exceljs';
import type { Clock } from '../../core/clock.ts';
import { prepareBatches } from './excel.batches.ts';
import { runExcelEngine } from './excel.engine.ts';
import {
  EXCEL_DATA_FILE,
  type ExcelData,
  type ExcelRowData,
  type ExcelSelection,
  type ExcelWork,
  excelInvalid,
} from './excel.types.ts';
import { loadEditableWorkbook, readSource } from './office.edit.ts';
import type { WorkbookRow, WorkbookSheet } from './office.workbook.ts';
import { workbookData } from './office.xlsx.ts';

function validatePlan({ inputs, output, checks, actions, onRowError }: ExcelPlan) {
  const { mode, base, writeColumns, addSheets } = output;
  if (mode === 'new') {
    if (base !== undefined || writeColumns.length || !addSheets.length)
      throw excelInvalid('New workbooks need addSheets and no base or writeColumns', 'output');
  } else if (!base || !inputs[base] || (!writeColumns.length && !addSheets.length)) {
    throw excelInvalid('Copy needs a base input and writeColumns or addSheets', 'output');
  }
  if (new Set(addSheets.map((name) => name.toLowerCase())).size !== addSheets.length)
    throw excelInvalid('Duplicate output sheet names', 'output.addSheets');
  if (checks.requiredPerRow.some((column) => !writeColumns.includes(column)))
    throw excelInvalid('requiredPerRow must refer to writeColumns', 'checks');
  if (checks.counts?.columns.some((column) => !writeColumns.includes(column)))
    throw excelInvalid('Counts require declared write columns', 'checks.counts');
  const validInput = (source: string, columns: string[]) => {
    const spec = inputs[source];
    if (!spec || columns.some((col) => !spec.columns.includes(col)))
      throw excelInvalid(`Unknown input or unselected column: ${source}`, 'inputs');
  };
  for (const pick of checks.unique) validInput(pick.source, pick.columns);
  for (const key of Object.keys(checks.rowCount ?? {})) validInput(key, []);
  for (const check of checks.sums) {
    validInput(check.source, [check.column]);
    if (!addSheets.includes(check.sheet)) throw excelInvalid('Unknown sum output sheet', 'checks.sums');
  }
  const ids = new Set<string>();
  for (const a of actions) {
    validInput(a.source, a.columns);
    if (ids.has(a.id)) throw excelInvalid('Duplicate action id', 'actions');
    ids.add(a.id);
    // 不能推断一个坏单元格会影响哪一列。让模型在审批前给出对应关系，避免污染其他独立结论。
    if (onRowError === 'report' && a.source === base && a.unit === 'cell' && writeColumns.length > 1 && !a.targets)
      throw excelInvalid(
        'Supply targets for each cell action when reporting errors to multiple columns. Map each affected output column to the input columns it depends on, e.g. targets={"E":["A","C"],"F":["B","D"]}. No external action ran.',
        'actions',
      );
    if (a.targets && a.columns.some((c) => !Object.values(a.targets ?? {}).some((deps) => deps.includes(c))))
      throw excelInvalid('Every action input column must have a dependent target when using targets', 'actions');
    for (const [column, deps] of Object.entries(a.targets ?? {})) {
      if (a.source !== base || !writeColumns.includes(column) || deps.some((c) => !a.columns.includes(c)))
        throw excelInvalid('targets must map base write columns to the action input columns', 'actions');
    }
  }
}

function selectedRows(
  sheet: WorkbookSheet,
  worksheet: ExcelJS.Worksheet,
  source: string,
  plan: ExcelPlan,
  budget: { cells: number },
) {
  const spec = plan.inputs[source];
  if (!spec) throw excelInvalid('Unknown input', 'inputs');
  const { fromRow, columns, skipEmpty, includeHidden } = spec;
  const end = spec.toRow ?? sheet.rows.at(-1)?.r ?? 0;
  const picked = columns.map((c) => [c, columnNumber(c)] as const);
  const output = new Set((source === plan.output.base ? plan.output.writeColumns : []).map(columnNumber));
  const rows: ExcelRowData[] = [];
  const stats: ExcelInputStats = {
    source,
    sheet: sheet.name,
    rows: 0,
    hidden: 0,
    uncached: 0,
    occupied: 0,
    firstRow: fromRow,
    lastRow: end,
  };
  const index = new Map(sheet.rows.map((r) => [r.r, r]));
  const header = index.get(fromRow - 1);
  const selected = new Set([...picked.map(([, c]) => c), ...output]);
  const signature = JSON.stringify([...selected].map((c) => [c, header?.cells.find((cell) => cell.c === c)?.v]));
  const headerHash = createHash('sha256').update(signature).digest('hex');
  function collect(row: number, record: WorkbookRow | undefined) {
    // 选区可保留空行。空行没有投影记录，隐藏状态仍须从底稿取得。
    const hidden = record?.hidden ?? worksheet.findRow(row)?.hidden ?? false;
    if (hidden && !includeHidden) return;
    const cells = new Map(record?.cells.map((cell) => [cell.c, cell]));
    const fields = picked.map(([name, c]) => [name, cells.get(c)] as const);
    if (
      skipEmpty &&
      !fields.some(([, cell]) => cell !== undefined && (cell.f !== undefined || (cell.v !== null && cell.v !== '')))
    )
      return;
    budget.cells += columns.length;
    if (budget.cells > OFFICE_CELLS_MAX) throw excelInvalid('Too many selected cells. Narrow your ranges', 'inputs');
    if (hidden) stats.hidden++;
    for (const [col, cell] of fields) {
      if (cell?.f !== undefined && cell.v === null)
        throw excelInvalid(
          'No cached formula result in ' +
            source +
            ' at ' +
            col +
            row +
            '. Recalculate and save the workbook before processing.',
          'inputs',
        );
      if (typeof cell?.v === 'number' && Number.isInteger(cell.v) && !Number.isSafeInteger(cell.v))
        throw excelInvalid(`Unsafe integer in ${source} at ${col}${row}. Provide exact identifiers as text.`, 'inputs');
    }
    for (const c of cells.keys()) if (output.has(c)) stats.occupied++;
    rows.push({ row, hidden, cells: Object.fromEntries(fields.map(([name, cell]) => [name, cell?.v ?? null])) });
  }
  if (skipEmpty) {
    for (const record of sheet.rows) if (record.r >= fromRow && record.r <= end) collect(record.r, record);
  } else {
    for (let row = fromRow; row <= end; row++) collect(row, index.get(row));
  }
  stats.rows = rows.length;
  return { stats, rows, headerHash };
}

function checkInputRows(plan: ExcelPlan, inputs: ExcelData) {
  for (const [source, count] of Object.entries(plan.checks.rowCount ?? {})) {
    if (inputs[source]?.length !== count) throw excelInvalid(`Row count mismatch: ${source}`, 'checks.rowCount');
  }
  for (const check of plan.checks.unique) {
    const keys = new Set<string>();
    for (const record of inputs[check.source] ?? []) {
      const values = check.columns.map((c) => record.cells[c]);
      const key = JSON.stringify(values);
      if (values.some((v) => v === null || v === '') || keys.has(key))
        throw excelInvalid(`Missing or duplicate key: ${check.source} row ${record.row}`, 'checks.unique');
      keys.add(key);
    }
  }
  const base = plan.output.base;
  if (base && (inputs[base]?.length ?? 0) * plan.checks.requiredPerRow.length > OFFICE_WRITE_CELLS_MAX)
    throw excelInvalid('Required writes exceed the cell limit', 'checks.requiredPerRow');
}

/** 必填列一定会写入。在可能产生外部副作用之前先拒绝已知冲突。 */
function checkActionTargets(plan: ExcelPlan, rows: ExcelRowData[], sheet: ExcelJS.Worksheet) {
  const required = plan.checks.requiredPerRow.map(columnNumber);
  if (rows.length * required.length > OFFICE_WRITE_CELLS_MAX)
    throw excelInvalid('Required writes exceed the cell limit', 'checks.requiredPerRow');
  for (const { row } of rows) {
    const record = sheet.findRow(row);
    if (!record) continue;
    for (const c of required) {
      const target = record.findCell(c);
      if (!target) continue;
      if (target.type === ExcelJS.ValueType.Merge)
        throw excelInvalid(`Cannot write a covered merged cell at ${target.address}`, 'output');
      if (target.value !== null && !plan.output.overwrite)
        throw excelInvalid(
          `Nonempty target ${target.address}. Select only input columns when skipping empty rows. Do not include output-only columns in inputs or set overwrite without explicit user authorization. No external action ran.`,
          'output',
        );
    }
  }
}

/** 同一文件只解析一次，脚本和业务动作只获得声明的投影。 */
export async function selectExcelData(work: ExcelWork, clock: Clock): Promise<ExcelSelection> {
  const { plan, sources, directory } = work;
  validatePlan(plan);
  const inputs: ExcelData = {};
  const stats: ExcelInputStats[] = [];
  const headers: Record<string, string> = {};
  const budget = { cells: 0 };
  for (const path of new Set(Object.values(sources))) {
    const book = await loadEditableWorkbook(await readSource(path, AttachmentFormat.Xlsx));
    const { workbook } = workbookData(book);
    for (const [alias, spec] of Object.entries(plan.inputs)) {
      if (sources[alias] !== path) continue;
      const sheet = workbook.sheets.find((item) => item.name === spec.sheet);
      const worksheet = book.getWorksheet(spec.sheet);
      if (!sheet || !worksheet) throw excelInvalid(`No such sheet in ${alias}: ${spec.sheet}`, 'inputs');
      if (
        alias === plan.output.base &&
        plan.output.addSheets.some((name) => book.worksheets.some((s) => s.name.toLowerCase() === name.toLowerCase()))
      )
        throw excelInvalid('One of the requested new sheets already exists', 'output.addSheets');
      const selected = selectedRows(sheet, worksheet, alias, plan, budget);
      if (alias === plan.output.base && plan.actions.length) {
        checkActionTargets(plan, selected.rows, worksheet);
      }
      inputs[alias] = selected.rows;
      headers[alias] = selected.headerHash;
      stats.push(selected.stats);
    }
  }
  checkInputRows(plan, inputs);
  const body = JSON.stringify(inputs);
  if (Buffer.byteLength(body) > EXCEL_SCRIPT.inputBytes)
    throw excelInvalid('Selected data exceeds byte limit. Narrow the input.', 'inputs');
  const batches = await prepareBatches(work, inputs);
  if (plan.actions.length)
    await runExcelEngine(plan.script, clock, { inputs, params: plan.params, results: {}, preflight: plan.actions });
  await writeFile(join(directory, EXCEL_DATA_FILE), body, { flag: 'wx' });
  return { inputs: stats, headers, batches };
}
