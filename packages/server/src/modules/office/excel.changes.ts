import {
  columnNumber,
  EXCEL_SCRIPT,
  type ExcelIssue,
  type ExcelPlan,
  excelAlias,
  excelColumn,
  excelIssueSchema,
  excelRow,
  OFFICE_WRITE_CELLS_MAX,
  sheetName,
  type XlsxCell,
  xlsxCellSchema,
} from '@aw/shared';
import { z } from 'zod';
import type { ExcelActionResults } from './excel.batches.ts';
import type { ExcelRawResult } from './excel.engine.ts';
import { type ExcelData, excelInvalid } from './excel.types.ts';

const validText = (value: string) =>
  value.length <= EXCEL_SCRIPT.maxCellChars &&
  Array.from(value).every((c) => c.charCodeAt(0) >= 32 || c === '\r' || c === '\n' || c === '\t');

const cell = xlsxCellSchema.refine((value) => {
  if (typeof value === 'string') return validText(value);
  if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
  if (!value || typeof value !== 'object') return true;
  if ('formula' in value) return validText(value.formula) && value.formula !== '=';
  const date = new Date(value.date);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value.date;
});
const change = z.strictObject({ source: excelAlias, row: excelRow, column: excelColumn, value: cell });
const sheet = z.strictObject({
  name: sheetName,
  headers: z.array(z.string().refine(validText)).min(1).max(EXCEL_SCRIPT.maxColumn),
  rows: z.array(z.array(cell).min(1)).max(OFFICE_WRITE_CELLS_MAX),
});
type Change = z.infer<typeof change>;
type Table = z.infer<typeof sheet>;
export type ExcelChanges = { changes: Change[]; sheets: Table[]; issues: ExcelIssue[]; written: number };

function checkTables(raw: ExcelRawResult, plan: ExcelPlan, inputs: ExcelData) {
  const pending = new Set(plan.output.addSheets);
  const sheets: Table[] = [];
  let written = 0;
  for (const item of raw.sheets) {
    const parsed = sheet.safeParse(item);
    if (!parsed.success) throw excelInvalid('Invalid sheet data. Check headers, values and formula safety');
    const table = parsed.data;
    if (!pending.delete(table.name)) throw excelInvalid('Duplicate or undeclared new sheet');
    if (!table.rows.every((row) => row.length === table.headers.length))
      throw excelInvalid('Sheet row width differs from header width');
    written += (table.rows.length + 1) * table.headers.length;
    sheets.push(table);
  }
  if (pending.size) throw excelInvalid('Not all addSheets were created');
  for (const check of plan.checks.sums) {
    const table = sheets.find((s) => s.name === check.sheet);
    if (!table) throw excelInvalid('Missing sum sheet');
    const amount = (v: XlsxCell | undefined) => {
      if (typeof v !== 'number' || !Number.isSafeInteger(v))
        throw excelInvalid('Sum checks require safe integer amounts');
      return BigInt(v);
    };
    const expected = inputs[check.source]?.reduce((sum, r) => sum + amount(r.cells[check.column]), 0n);
    const i = columnNumber(check.outputColumn) - 1;
    if (i >= table.headers.length || table.rows.reduce((sum, r) => sum + amount(r[i]), 0n) !== expected)
      throw excelInvalid('The output column does not reconcile to its input', 'checks.sums');
  }
  return { sheets, written };
}

function reportedIssues(raw: ExcelRawResult, rows: Map<string, Set<number>>, actions: ExcelActionResults) {
  // 同一个错误可被外部动作和脚本分别标在来源格与结果格。以受影响的结果位置计数，保留来源供复核。
  const key = (source: string, row: number, column: string) => `${source}:${row}:${column}`;
  const issues = new Map<string, ExcelIssue>();
  const causes = new Set<string>();
  for (const issue of [...actions.failures, ...actions.guards.values()]) {
    const { source, row, column } = issue;
    issues.set(key(source, row, column), issue);
    for (const c of issue.causes ?? []) causes.add(key(source, row, c));
  }
  for (const item of raw.issues) {
    const parsed = excelIssueSchema.safeParse(item);
    if (!parsed.success || !rows.get(parsed.data.source)?.has(parsed.data.row))
      throw excelInvalid('Invalid issue coordinates or code');
    const issue = parsed.data;
    if (!/^[A-Z][A-Z0-9_:-]{0,79}$/.test(issue.code)) issue.code = 'ROW_ERROR';
    const cell = key(issue.source, issue.row, issue.column);
    if (!causes.has(cell) && !issues.has(cell)) issues.set(cell, issue);
  }
  return [...issues.values()];
}

/** 不信任脚本给出的坐标和数量。用上游工作簿原行号核验，逐格检查、禁止越界或重复。 */
export function validateExcelChanges(
  plan: ExcelPlan,
  inputs: ExcelData,
  raw: ExcelRawResult,
  actions: ExcelActionResults,
): ExcelChanges {
  const { sheets, written } = checkTables(raw, plan, inputs);
  const rows = new Map(Object.entries(inputs).map(([alias, records]) => [alias, new Set(records.map((r) => r.row))]));
  const issues = reportedIssues(raw, rows, actions);
  if (issues.length && plan.onRowError === 'stop')
    throw excelInvalid(`Row errors: ${issues.length}. Inspect the input or explicitly choose onRowError=report.`);
  const { base, writeColumns } = plan.output;
  const changes = new Map<string, Change>();
  for (const item of raw.changes) {
    const parsed = change.safeParse(item);
    if (!parsed.success) throw excelInvalid('Invalid ctx.set. Check cell types, length, dates and formula safety.');
    const { source, column, row } = parsed.data;
    if (base !== source || !writeColumns.includes(column) || !rows.get(source)?.has(row))
      throw excelInvalid('Write outside the declared base rows or writeColumns');
    const key = column + row;
    if (changes.has(key)) throw excelInvalid(`Duplicate write at ${key}`);
    changes.set(key, parsed.data);
  }
  for (const [key, { source, row, column, code }] of actions.guards) {
    changes.set(key, { source, row, column, value: code === 'MISSING' ? '缺失' : '转换失败' });
  }
  if (base) {
    for (const row of rows.get(base) ?? []) {
      for (const column of plan.checks.requiredPerRow) {
        const value = changes.get(column + row)?.value;
        if (value === undefined || value === null || value === '')
          throw excelInvalid(`Missing required result at ${column}${row}`, 'checks.requiredPerRow');
      }
    }
  }
  const total = written + changes.size;
  if (!total || total > OFFICE_WRITE_CELLS_MAX) throw excelInvalid('Empty or oversized write set');
  return { changes: [...changes.values()], sheets, issues, written: total };
}
