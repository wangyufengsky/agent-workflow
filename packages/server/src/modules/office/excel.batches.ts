import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXCEL_SCRIPT, type ExcelAction, type ExcelIssue } from '@aw/shared';
import { z } from 'zod';
import {
  type ExcelBatch,
  type ExcelData,
  type ExcelResult,
  type ExcelResults,
  type ExcelRowData,
  type ExcelSelection,
  type ExcelWork,
  excelInvalid,
} from './excel.types.ts';

/** 一个批次只包含动作授权的列。ID 在该动作内唯一，空值由宿主单独标识。 */
function* records(action: ExcelAction, rows: ExcelRowData[]) {
  for (const { row, cells } of rows) {
    const prefix = `${action.source}:${row}:`;
    if (action.unit === 'row') {
      const value = Object.fromEntries(action.columns.map((c) => [c, cells[c]]));
      yield { id: prefix, row, value, missing: action.columns.every((c) => cells[c] === null || cells[c] === '') };
    } else {
      for (const c of action.columns) {
        const value = cells[c];
        yield { id: prefix + c, row, column: c, value, missing: value === null || value === '' };
      }
    }
  }
}

export async function prepareBatches(work: ExcelWork, data: ExcelData) {
  const batches: ExcelSelection['batches'] = {};
  let bytes = 0;
  for (const [i, action] of work.plan.actions.entries()) {
    const parts: ExcelBatch[] = [];
    let lines: string[] = [];
    async function flush() {
      const root = join(work.directory, `batch-${i}-${parts.length}`);
      const batch = { input: `${root}.in`, output: `${root}.out`, count: lines.length };
      await writeFile(batch.input, `${lines.join('\n')}\n`, { flag: 'wx' });
      parts.push(batch);
      lines = [];
    }
    for (const { missing, ...item } of records(action, data[action.source] ?? [])) {
      if (missing) {
        if (work.plan.onRowError === 'stop')
          throw excelInvalid(
            'Missing action input at ' +
              item.id +
              '. External actions have not run. If the user asks to mark errors and continue, preview with onRowError="report".',
            'onRowError',
          );
        continue;
      }
      const line = JSON.stringify(item);
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > EXCEL_SCRIPT.inputBytes) throw excelInvalid('Skill input exceeds total byte limit', 'actions');
      lines.push(line);
      if (lines.length === EXCEL_SCRIPT.batchRows) await flush();
    }
    if (lines.length) await flush();
    batches[action.id] = parts;
  }
  return batches;
}

const recordId = z.object({ id: z.string() });
const reply = z.discriminatedUnion('status', [
  z.strictObject({ id: z.string(), status: z.literal('ok'), value: z.unknown().refine((v) => v !== undefined) }),
  z.strictObject({ id: z.string(), status: z.literal('error'), code: z.string().regex(/^[a-zA-Z0-9_:-]{1,64}$/) }),
]);
function replyOf(line: string) {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    throw excelInvalid('Invalid NDJSON from Skill', 'actions');
  }
  const parsed = reply.safeParse(obj);
  if (!parsed.success)
    throw excelInvalid('Skill must return {id,status:"ok",value} or {id,status:"error",code}', 'actions');
  if (parsed.data.status === 'ok') {
    // CLI 中的长编号应为字符串，避免 JSON.parse 或再次编码时被取整或变成 null。
    const stack: unknown[] = [parsed.data.value];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))
        throw excelInvalid('Unsafe Skill number. Return exact identifiers and large integers as strings.', 'actions');
      if (v && typeof v === 'object') for (const child of Object.values(v)) stack.push(child);
    }
  }
  return parsed.data;
}

async function readBatch(batch: ExcelBatch, output: Record<string, ExcelResult>, budget: { bytes: number }) {
  const stat = await lstat(batch.output);
  budget.bytes += stat.size;
  if (!stat.isFile() || budget.bytes > EXCEL_SCRIPT.inputBytes)
    throw excelInvalid('Invalid or oversized Skill output', 'actions');
  checkExcelBatch(await readFile(batch.input, 'utf8'), await readFile(batch.output, 'utf8'), false, output);
}

/** 每批进程返回后立即检查，失败不继续调用。回填时在 worker 中独立重新核对。 */
export function checkExcelBatch(
  input: string,
  text: string,
  stopOnError: boolean,
  output?: Record<string, ExcelResult>,
) {
  const ids = new Set(
    input
      .trimEnd()
      .split('\n')
      .map((line) => recordId.parse(JSON.parse(line)).id),
  );
  for (const line of text.trimEnd().split('\n')) {
    const { id, ...result } = replyOf(line);
    if (!ids.delete(id)) throw excelInvalid('Duplicate or unknown Skill result id', 'actions');
    if (stopOnError && result.status === 'error')
      throw excelInvalid(
        `Skill conversion failed at ${id}. Check the input or choose onRowError="report" to continue.`,
        'actions',
      );
    if (output) output[id] = result;
  }
  if (ids.size) throw excelInvalid(`Missing Skill results: ${ids.size}`, 'actions');
}

export type ExcelGuard = ExcelIssue & { code: 'MISSING' | 'CONVERSION_ERROR' };
export type ExcelActionResults = {
  results: ExcelResults;
  errors: Record<string, number>;
  guards: Map<string, ExcelGuard>;
  failures: ExcelIssue[];
};

export async function collectExcelResults(
  work: ExcelWork,
  data: ExcelData,
  selection: ExcelSelection,
): Promise<ExcelActionResults> {
  const results: ExcelResults = {};
  const errors: Record<string, number> = {};
  const guards = new Map<string, ExcelGuard>();
  const failures: ExcelIssue[] = [];
  const budget = { bytes: 0 };
  const { output } = work.plan;
  for (const action of work.plan.actions) {
    const actionResults: Record<string, ExcelResult> = {};
    for (const batch of selection.batches[action.id] ?? []) await readBatch(batch, actionResults, budget);
    let count = 0;
    for (const item of records(action, data[action.source] ?? [])) {
      if (item.missing) actionResults[item.id] = { status: 'missing' };
      const result = actionResults[item.id];
      if (!result) throw excelInvalid('Skill result cannot be linked', 'actions');
      if (result.status === 'ok') continue;
      if (result.status === 'error') count++;
      const code = result.status === 'missing' ? 'MISSING' : 'CONVERSION_ERROR';
      const { row } = item;
      let guarded = false;
      if (action.source === output.base) {
        for (const column of output.writeColumns) {
          const deps = action.targets?.[column] ?? (action.targets ? [] : action.columns);
          if (!deps.length || ('column' in item && item.column && !deps.includes(item.column))) continue;
          const key = column + row;
          const prior = guards.get(key);
          const causes = new Set(prior?.causes);
          for (const origin of item.column ? [item.column] : deps) causes.add(origin);
          guards.set(key, {
            source: action.source,
            row,
            column,
            causes: [...causes],
            code: prior?.code === 'CONVERSION_ERROR' ? prior.code : code,
          });
          guarded = true;
        }
      }
      if (!guarded) {
        const column = item.column ?? action.columns[0];
        if (!column) throw excelInvalid('Missing input column', 'actions');
        failures.push({ source: action.source, row, column, code });
      }
    }
    errors[action.id] = count;
    results[action.id] = actionResults;
  }
  return { results, errors, guards, failures };
}
