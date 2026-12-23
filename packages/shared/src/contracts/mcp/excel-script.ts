import { z } from 'zod';
import { EXCEL_SCRIPT } from '../../constants/limits.ts';
import { columnNumber } from '../../naming.ts';
import { artifactNameSchema } from '../artifact-name.ts';
import { officeLossSchema, officeSourceSchema, sheetName } from './office-write.ts';

export const excelAlias = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name), 'Use a distinct identifier');
export const excelColumn = z
  .string()
  .regex(/^[A-Z]{1,3}$/)
  .refine((c) => columnNumber(c) <= EXCEL_SCRIPT.maxColumn);
export const excelRow = z.number().int().min(1).max(EXCEL_SCRIPT.maxRow);
const columns = z
  .array(excelColumn)
  .max(EXCEL_SCRIPT.maxColumns)
  .refine((items) => new Set(items).size === items.length, 'Remove duplicate columns');
const selection = z.strictObject({
  sheet: sheetName,
  columns: columns
    .min(1)
    .describe('Data input columns only. Exclude output-only columns. Empty rows are determined by this list.'),
  fromRow: excelRow.default(2),
  toRow: excelRow
    .optional()
    .describe('Inclusive hard stop. Omit to process the entire sheet, including when reusing a template.'),
  includeHidden: z.boolean().default(true),
  skipEmpty: z.boolean().default(true),
});
const sources = z
  .record(
    excelAlias,
    selection
      .extend({
        attachment_id: z.string().min(1).optional(),
        file: z.string().min(1).optional(),
      })
      .refine((x) => Boolean(x.attachment_id) !== Boolean(x.file), 'Specify exactly one attachment_id or file')
      .refine((x) => x.toRow === undefined || x.toRow >= x.fromRow, 'toRow precedes fromRow'),
  )
  .refine((x) => Object.keys(x).length > 0 && Object.keys(x).length <= EXCEL_SCRIPT.maxSources)
  .describe(
    'Map input aliases to {attachment_id or file, sheet, columns, fromRow?, toRow?}. Rows keep Excel row numbers.',
  );
const outputName = artifactNameSchema.regex(/\.xlsx$/i);
const destination = z.strictObject({
  mode: z.enum(['copy', 'new']),
  base: excelAlias.optional().describe('Input alias to copy and modify with ctx.set.'),
  writeColumns: columns.default([]).describe('Only these columns of base may be set.'),
  addSheets: z.array(sheetName).max(50).default([]).describe('New sheets that main must create using ctx.addSheet.'),
  overwrite: z.boolean().default(false).describe('Explicit user intent to replace nonempty cells in the output copy.'),
});
const parameters = z
  .record(excelAlias, z.union([z.string().max(1024), z.number(), z.boolean()]))
  .refine((values) => Object.keys(values).length <= 32)
  .describe('Non-sensitive scalar options for ctx.params. Keep records and secrets out of parameters.');
const action = z.strictObject({
  id: excelAlias,
  skill: z.string().min(1).max(64),
  action: excelAlias.describe('Name in the selected Skill’s excel-actions.json. No command strings.'),
  source: excelAlias,
  unit: z.enum(['cell', 'row']).default('cell'),
  parameters: z
    .array(excelAlias)
    .max(32)
    .optional()
    .describe('Names of params approved for this action by its manifest.'),
  columns: columns.min(1),
  targets: z
    .record(excelColumn, columns.min(1))
    .optional()
    .describe(
      'Map each affected output to its source letters, e.g. {"E":["A","C"],"F":["B","D"]}. Required for cell actions on the base with multiple write columns and onRowError=report.',
    ),
});
export type ExcelAction = z.infer<typeof action>;

const checks = z.strictObject({
  requiredPerRow: columns
    .default([])
    .describe('Require a nonempty write in each of these columns for every selected base row.'),
  counts: z
    .strictObject({
      columns: columns.min(1).max(32),
      labels: z
        .array(z.string().min(1).max(80))
        .min(1)
        .max(16)
        .refine((labels) => new Set(labels).size === labels.length),
    })
    .optional()
    .describe(
      'Count only declared text labels in written output columns, e.g. {columns:["E","F"],labels:["same","different"]}.',
    ),
  unique: z
    .array(z.strictObject({ source: excelAlias, columns: columns.min(1) }))
    .max(20)
    .default([]),
  rowCount: z.record(excelAlias, z.number().int().nonnegative()).optional(),
  sums: z
    .array(z.strictObject({ source: excelAlias, column: excelColumn, sheet: sheetName, outputColumn: excelColumn }))
    .max(20)
    .default([])
    .describe('Reconcile integer input column totals to a new sheet column below its header.'),
});
const rules = {
  script: z
    .string()
    .min(1)
    .max(EXCEL_SCRIPT.sourceChars)
    .describe('Synchronous JavaScript function main(ctx) { ... }. No Node, imports, I/O or async.'),
  actions: z.array(action).max(EXCEL_SCRIPT.maxActions).default([]),
  checks: checks.prefault({}),
  onRowError: z
    .enum(['stop', 'report'])
    .describe(
      'Use report whenever the user wants missing or failed inputs marked and processing continued. stop blocks delivery on any row issue.',
    )
    .default('stop'),
};
export const excelPlanSchema = z.strictObject({
  inputs: sources,
  output: destination.extend({ file: outputName }),
  params: parameters.default({}),
  ...rules,
});
export type ExcelPlan = z.infer<typeof excelPlanSchema>;

/** 模板只保留选择规则和表头摘要。复用时由调用者重新绑定所有来源和文件名。 */
export const excelTemplateSchema = z.strictObject({
  version: z.literal(1),
  inputs: z.record(excelAlias, selection.extend({ headerHash: z.string() })),
  output: destination,
  parameterTypes: z.record(excelAlias, z.enum(['string', 'number', 'boolean'])),
  actionVersions: z.record(excelAlias, z.number().int().positive()),
  ...rules,
});
export type ExcelTemplate = z.infer<typeof excelTemplateSchema>;

export const excelScriptInputSchema = z.strictObject({
  inputs: sources.optional(),
  output: excelPlanSchema.shape.output.optional(),
  params: parameters.optional(),
  script: rules.script
    .optional()
    .describe(
      'Required for inline preview and run, including Skill actions. Write function main(ctx) { ... }. Omit only with template or plan_id.',
    ),
  actions: rules.actions.removeDefault().optional(),
  checks: checks.optional(),
  onRowError: rules.onRowError.removeDefault().optional(),
  mode: z.enum(['preview', 'run']).default('preview'),
  plan_id: z.uuid().optional().describe('After preview use mode=run with only plan_id.'),
  template: z
    .strictObject({
      skill: z.string().min(1).describe('Selected Skill containing excel-template.json.'),
      bindings: z.record(excelAlias, officeSourceSchema),
      params: parameters.optional().describe('Provide the named options and types required by this saved template.'),
      file: outputName,
      overwrite: z
        .boolean()
        .optional()
        .describe(
          'Only set for explicit permission to replace nonempty cells in this new copy. A saved template cannot authorize it.',
        ),
    })
    .optional(),
});
export type ExcelScriptInput = z.infer<typeof excelScriptInputSchema>;

export const excelProgressSchema = z.object({
  phase: z.enum(['reading', 'action', 'checking', 'publishing']),
  rows: z.number(),
  processed: z.number(),
  total: z.number(),
  skill: z.string().optional(),
});
export type ExcelProgress = z.infer<typeof excelProgressSchema>;

export const excelIssueSchema = z.strictObject({
  source: excelAlias,
  row: excelRow,
  column: excelColumn,
  code: z.string().min(1).max(80),
});
const recordedIssue = excelIssueSchema.extend({ causes: columns.optional() });
export type ExcelIssue = z.infer<typeof recordedIssue>;
export const excelInputStatsSchema = z.object({
  source: z.string(),
  sheet: z.string(),
  rows: z.number(),
  hidden: z.number(),
  uncached: z.number(),
  occupied: z.number(),
  firstRow: z.number(),
  lastRow: z.number(),
});
export type ExcelInputStats = z.infer<typeof excelInputStatsSchema>;
export const excelSummarySchema = z.object({
  inputs: z.array(excelInputStatsSchema),
  actions: z.array(
    z.object({
      id: z.string(),
      skill: z.string(),
      version: z.number(),
      records: z.number(),
      batches: z.number(),
      missing: z.number(),
      errors: z.number(),
    }),
  ),
  counts: z.array(
    z.object({
      column: excelColumn,
      labels: z.array(z.object({ label: z.string(), count: z.number() })),
      other: z.number(),
    }),
  ),
  written: z.number(),
  issues: z.number(),
  issueSamples: z.array(recordedIssue),
  addedSheets: z.array(z.object({ name: z.string(), rows: z.number() })),
  structureOnly: z.boolean(),
  elapsedMs: z.number(),
});
export type ExcelSummary = z.infer<typeof excelSummarySchema>;

/** 交付记录由本机界面展示。给模型的回执不包含模板正文。 */
export const excelReceiptSchema = excelSummarySchema.extend({
  template: excelTemplateSchema,
  scriptHash: z.string(),
  inputHash: z.string(),
  createdAt: z.number(),
});
export type ExcelReceipt = z.infer<typeof excelReceiptSchema>;

export const excelScriptOutputSchema = excelSummarySchema.extend({
  status: z.enum(['preview', 'prepared', 'completed', 'with_issues']),
  plan_id: z.uuid().optional(),
  file: z.string().optional(),
  version_id: z.string().optional(),
  lost: z.array(officeLossSchema),
  samples: z.array(z.object({ sheet: z.string(), cell: z.string(), before: z.string(), after: z.string() })).optional(),
  next: z.string().optional(),
});
export type ExcelScriptOutput = z.infer<typeof excelScriptOutputSchema>;

export const excelScriptDescription =
  'Run a local JS script over Excel attachments or a current workbook. Use for bulk transforms, joins and per-row comparisons. ' +
  'Preview requires inputs, output AND script together even with actions. After validation errors correct the plan here. For a successful preview run with plan_id only. Direct mode=run also works. ' +
  'Example inputs={"data":{"attachment_id":"...","sheet":"Sheet1","columns":["A","C"]}}, output={"mode":"copy","base":"data","file":"result.xlsx","writeColumns":["E"]}, ' +
  "script=\"function main(ctx){for(const {row,cells} of ctx.rows('data')) ctx.set('data',row,'E',cells.A===cells.C?'same':'different')}\". " +
  'Declare output.addSheets for ctx.addSheet(name,headers) and ctx.append(name,values). To count output labels declare checks.counts in advance. Successful runs verify the saved workbook automatically. Do not issue probe scripts or throw data to read it back. ' +
  'For approved Skill actions call ctx.result(actionId,source,row,column) (omit column for row unit), returning {status: ok|missing|error, value?}. Use ctx.issue(source,row,column,code) and onRowError=report to deliver flagged rows. Never return or log raw inputs.';
