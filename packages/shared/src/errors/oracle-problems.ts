import { z } from 'zod';

export const OracleProblem = {
  Missing: 'MISSING',
  Mismatch: 'MISMATCH',
  Path: 'PATH',
  Read: 'READ',
  Settings: 'SETTINGS',
  Bridge: 'BRIDGE',
  Java: 'JAVA',
} as const;
export type OracleProblem = (typeof OracleProblem)[keyof typeof OracleProblem];
export const oracleProblemSchema = z.enum(OracleProblem);
