import { EXCEL_SCRIPT, excelAlias } from '@aw/shared';
import { z } from 'zod';

const executableName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/);
const dataFile = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
const declaration = z
  .strictObject({
    name: excelAlias,
    entry: z.string().min(1),
    interpreter: executableName,
    parameters: z.record(excelAlias, z.enum(['number', 'boolean', 'string'])).default({}),
    args: z
      .array(
        z
          .string()
          .max(512)
          .refine((arg) => !arg.includes('\0')),
      )
      .max(32)
      .default([]),
    requires: z.array(executableName).max(10).default([]),
    resources: z.array(z.string()).max(50).default([]),
    mode: z.enum(['single', 'batch']).default('batch'),
    io: z.enum(['files', 'stdio']).default('files'),
    input: dataFile.default('records.ndjson'),
    output: dataFile.default('results.ndjson'),
  })
  .refine((a) => a.input.toLowerCase() !== a.output.toLowerCase());
export type ExcelCommand = z.infer<typeof declaration>;
export const manifest = z.union([
  declaration,
  z.strictObject({ actions: z.array(declaration).min(1).max(EXCEL_SCRIPT.maxActions) }),
]);
