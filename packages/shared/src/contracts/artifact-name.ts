import { z } from 'zod';

export const artifactNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^/\\:<>"|?*]+\.(docx|xlsx|md|txt)$/i, 'Use a file name ending in .docx, .xlsx, .md or .txt')
  .refine((name) => Array.from(name).every((char) => char.charCodeAt(0) >= 32), 'Use a printable file name')
  .refine((name) => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name), 'Use a portable file name');
