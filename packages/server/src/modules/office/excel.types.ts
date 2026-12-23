import {
  AppError,
  ErrorCode,
  type ExcelInputStats,
  type ExcelIssue,
  type ExcelPlan,
  type ExcelScriptOutput,
  type OfficeLossItem,
} from '@aw/shared';
import type { WorkbookValue } from './office.workbook.ts';

export const excelInvalid = (message: string, path = 'script') =>
  new AppError(ErrorCode.ValidationFailed, message, { issues: [{ path: path.split('.'), message }] });

export type ExcelRowData = { row: number; hidden: boolean; cells: Record<string, WorkbookValue> };
export type ExcelData = Record<string, ExcelRowData[]>;
export type ExcelResult = { status: 'ok'; value: unknown } | { status: 'error'; code: string } | { status: 'missing' };
export type ExcelResults = Record<string, Record<string, ExcelResult>>;

export type ExcelBatch = { input: string; output: string; count: number };
export type ExcelWork = {
  plan: ExcelPlan;
  directory: string;
  sources: Record<string, string>;
  structureOnly: boolean;
};
export type ExcelSelection = {
  inputs: ExcelInputStats[];
  headers: Record<string, string>;
  batches: Record<string, ExcelBatch[]>;
};
export type ExcelEvaluation = {
  written: number;
  counts: ExcelScriptOutput['counts'];
  addedSheets: ExcelScriptOutput['addedSheets'];
  issues: number;
  issueSamples: ExcelIssue[];
  errors: Record<string, number>;
  lost: OfficeLossItem[];
  samples: NonNullable<ExcelScriptOutput['samples']>;
};

export const EXCEL_DATA_FILE = 'rows.json';
export const EXCEL_OUTPUT_FILE = 'result.xlsx';
