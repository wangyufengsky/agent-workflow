import { z } from 'zod';

/** Shared problem codes for JDBC-bridged database drivers (ClickHouse / Oracle, 24). */
export const JdbcDriverProblem = {
  Missing: 'MISSING',
  Mismatch: 'MISMATCH',
  Path: 'PATH',
  Read: 'READ',
  Settings: 'SETTINGS',
  Bridge: 'BRIDGE',
  Java: 'JAVA',
} as const;
export type JdbcDriverProblem = (typeof JdbcDriverProblem)[keyof typeof JdbcDriverProblem];
export const jdbcDriverProblemSchema = z.enum(JdbcDriverProblem);
