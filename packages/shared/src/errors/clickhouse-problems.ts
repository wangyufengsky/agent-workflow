import { z } from 'zod';

export const ClickhouseProblem = {
  Missing: 'MISSING',
  Mismatch: 'MISMATCH',
  Path: 'PATH',
  Read: 'READ',
  Settings: 'SETTINGS',
  Bridge: 'BRIDGE',
  Java: 'JAVA',
} as const;
export type ClickhouseProblem = (typeof ClickhouseProblem)[keyof typeof ClickhouseProblem];
export const clickhouseProblemSchema = z.enum(ClickhouseProblem);
