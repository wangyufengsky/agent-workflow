import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AttachmentFormat,
  columnNumber,
  EXCEL_SCRIPT,
  type ExcelScriptOutput,
  OFFICE_ATTACHMENT_BYTES_MAX,
  OFFICE_UNZIPPED_BYTES_MAX,
  type XlsxCell,
} from '@aw/shared';
import ExcelJS from 'exceljs';
import type { Clock } from '../../core/clock.ts';
import { collectExcelResults } from './excel.batches.ts';
import { type ExcelChanges, validateExcelChanges } from './excel.changes.ts';
import { runExcelEngine } from './excel.engine.ts';
import {
  EXCEL_DATA_FILE,
  EXCEL_OUTPUT_FILE,
  type ExcelData,
  type ExcelEvaluation,
  type ExcelSelection,
  type ExcelWork,
  excelInvalid,
} from './excel.types.ts';
import { loadEditableWorkbook, readSource, workbookLosses } from './office.edit.ts';
import { cellValue } from './office.write.ts';
import { workbookData } from './office.xlsx.ts';
import { assertUnzipsWithin, zipEntries } from './office.zip.ts';

function sample(value: XlsxCell) {
  if (value === null) return '';
  if (typeof value !== 'object') return String(value).slice(0, 100);
  return 'date' in value ? value.date : `=${value.formula.slice(0, 99)}`;
}

function applyChanges(book: ExcelJS.Workbook, work: ExcelWork, edits: ExcelChanges, preview: boolean) {
  const samples: NonNullable<ExcelScriptOutput['samples']> = [];
  const { base, overwrite } = work.plan.output;
  const sheet = base ? book.getWorksheet(work.plan.inputs[base]?.sheet) : undefined;
  for (const { row, column, value } of edits.changes) {
    if (!sheet) throw excelInvalid('Missing target worksheet');
    const target = sheet.getCell(row, columnNumber(column));
    if (target.type === ExcelJS.ValueType.Merge)
      throw excelInvalid(`Cannot write a covered merged cell at ${target.address}`);
    if (target.value !== null && !overwrite && !preview)
      throw excelInvalid(
        `Nonempty target ${target.address}. Check preview and explicitly authorize overwrite in the copy.`,
      );
    if (!work.structureOnly && samples.length < EXCEL_SCRIPT.sampleSize)
      samples.push({
        sheet: sheet.name,
        cell: target.address,
        before: target.text.slice(0, 100),
        after: sample(value),
      });
    target.value = cellValue(value);
  }
  for (const table of edits.sheets) {
    const added = book.addWorksheet(table.name);
    const heading = added.addRow(table.headers);
    heading.font = { bold: true };
    added.views = [{ state: 'frozen', ySplit: 1 }];
    for (const values of table.rows) {
      const record = added.addRow(values.map(cellValue));
      if (!work.structureOnly && samples.length < EXCEL_SCRIPT.sampleSize)
        samples.push({
          sheet: added.name,
          cell: `A${record.number}`,
          before: '',
          after: values.map(sample).join(' | ').slice(0, 100),
        });
    }
  }
  return samples;
}

async function writeVerifiedBook(work: ExcelWork, edits: ExcelChanges, preview: boolean) {
  const base = work.plan.output.base;
  const source = base ? work.sources[base] : undefined;
  const bytes = source ? await readSource(source, AttachmentFormat.Xlsx) : undefined;
  const book = bytes ? await loadEditableWorkbook(bytes) : new ExcelJS.Workbook();
  const samples = applyChanges(book, work, edits, preview);
  // 只应用了核验过的变更。回读比对所有单元格、公式、合并区及隐藏标记，包括未声明写入的工作表。
  const expected = workbookData(book);
  const out = Buffer.from(await book.xlsx.writeBuffer());
  if (out.length > OFFICE_ATTACHMENT_BYTES_MAX) throw excelInvalid('Output exceeds the Excel attachment byte limit');
  await assertUnzipsWithin(out, zipEntries(out), OFFICE_UNZIPPED_BYTES_MAX);
  const verified = workbookData(await loadEditableWorkbook(out));
  if (!isDeepStrictEqual(verified, expected))
    throw excelInvalid('Workbook readback differs. Output was not published.');
  const lost = bytes ? workbookLosses(bytes, out, 0) : [];
  if (!preview) await writeFile(join(work.directory, EXCEL_OUTPUT_FILE), out, { flag: 'wx' });
  return { lost, samples };
}

/** 只统计计划里的固定标签和已回读的写入位置。未声明的值只计数，不回传原文。 */
function countLabels(work: ExcelWork, edits: ExcelChanges): ExcelEvaluation['counts'] {
  const counts = work.plan.checks.counts;
  if (!counts) return [];
  const byColumn = new Map(
    counts.columns.map((column) => [column, { labels: new Map(counts.labels.map((label) => [label, 0])), other: 0 }]),
  );
  for (const { column, value } of edits.changes) {
    const item = byColumn.get(column);
    if (!item) continue;
    const n = typeof value === 'string' ? item.labels.get(value) : undefined;
    if (n !== undefined && typeof value === 'string') item.labels.set(value, n + 1);
    else item.other++;
  }
  return Array.from(byColumn, ([column, { labels, other }]) => ({
    column,
    labels: Array.from(labels, ([label, count]) => ({ label, count })),
    other,
  }));
}

export async function evaluateExcelData(
  work: ExcelWork,
  selection: ExcelSelection,
  preview: boolean,
  clock: Clock,
): Promise<ExcelEvaluation> {
  const inputs: ExcelData = JSON.parse(await readFile(join(work.directory, EXCEL_DATA_FILE), 'utf8'));
  const actions = await collectExcelResults(work, inputs, selection);
  const raw = await runExcelEngine(work.plan.script, clock, {
    inputs,
    results: actions.results,
    params: work.plan.params,
  });
  const edits = validateExcelChanges(work.plan, inputs, raw, actions);
  const { lost, samples } = await writeVerifiedBook(work, edits, preview);
  return {
    errors: actions.errors,
    written: edits.written,
    counts: countLabels(work, edits),
    addedSheets: edits.sheets.map((s) => ({ name: s.name, rows: s.rows.length })),
    issues: edits.issues.length,
    issueSamples: edits.issues
      .slice(0, EXCEL_SCRIPT.issueSamples)
      .map((issue) =>
        work.structureOnly && issue.code !== 'MISSING' && issue.code !== 'CONVERSION_ERROR'
          ? { ...issue, code: 'ROW_ERROR' }
          : issue,
      ),
    lost,
    samples,
  };
}
