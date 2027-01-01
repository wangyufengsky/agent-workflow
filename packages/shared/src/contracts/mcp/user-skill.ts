import { z } from 'zod';

export const SKILL_PERMISSION = 'skill_script';

const field = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'));
const offset = z.number().int().nonnegative();
export const userSkillInputSchema = z.object({
  action: z.enum(['list', 'load', 'read', 'run']),
  name: field.optional(),
  path: field.optional(),
  interpreter: field.optional(),
  args: z.array(z.string().refine((arg) => !arg.includes('\0'))).optional(),
  offset: offset.optional(),
});
export type UserSkillInput = z.infer<typeof userSkillInputSchema>;
export const userSkillOutputSchema = z.object({
  skills: z
    .array(
      z.union([
        z.object({ name: z.string(), description: z.string(), version: z.number() }),
        z.object({ name: z.string(), description: z.string(), source: z.literal('OpenCode') }),
      ]),
    )
    .optional(),
  source: z.literal('OpenCode').optional(),
  name: z.string().optional(),
  version: z.number().optional(),
  files: z.array(z.string()).optional(),
  content: z.string().optional(),
  nextOffset: z.number().optional(),
  totalChars: z.number().optional(),
  nextCall: z.object({ action: z.enum(['load', 'read']), name: field, path: field.optional(), offset }).optional(),
  outputDirectory: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
});
export const USER_SKILL_DESCRIPTION =
  'Use only the user skills available for this turn. list shows names and descriptions. load with name returns instructions without the YAML header and lists package files. read with name and path reads a raw text file. For either action, nextOffset < totalChars means more text remains. Pass nextCall unchanged to this tool for the next page. run with name, path, interpreter (e.g. node, python3, sh) and optional args runs the packaged file in a disposable copy of its package root, subject to approval. Read resources relative to that root and use AW_WORK_DIR for work inputs and AW_OUTPUT_DIR for persistent outputs. No shell expansion.';
