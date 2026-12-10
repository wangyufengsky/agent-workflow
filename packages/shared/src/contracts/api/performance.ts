import { z } from 'zod';
import { FunctionalTestStatus } from './functional-testing.ts';

export const PERF_DIAGNOSE_WORKFLOW_KEY = 'perf_diagnose';

export const performanceMetricsSchema = z.object({
  throughput: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  p99: z.number().nonnegative(),
  errorRate: z.number().nonnegative(),
  backlogAfterDrain: z.number().nonnegative().optional(),
  rawFiles: z.array(z.string().min(1)).optional(),
});
export type PerformanceMetrics = z.infer<typeof performanceMetricsSchema>;

const statement = z.string().trim().min(1);

export const performanceDiagnosisSchema = z.object({
  candidates: z.array(
    z.object({
      cause: statement,
      evidence: z.array(statement).min(1),
      alternatives: z.array(statement),
    }),
  ),
  additionalData: z.array(statement),
  experiments: z.array(statement).optional(),
});
export type PerformanceDiagnosis = z.infer<typeof performanceDiagnosisSchema>;

export const PERF_OPTIMIZE_WORKFLOW_KEY = 'perf_optimize';
export const PERF_BASELINE_NODE_KEY = 'perf_baseline';
export const PERF_VERIFY_NODE_KEY = 'perf_verify';
export const isPerformanceVerifyNode = (key: string) =>
  key === PERF_VERIFY_NODE_KEY || key.startsWith(`${PERF_VERIFY_NODE_KEY}_`);
export const isPerformanceRunNode = (key: string) => key === PERF_BASELINE_NODE_KEY || isPerformanceVerifyNode(key);

export const diffScopePathsSchema = z.array(z.string().trim().min(1)).min(1);
export const performanceOptimizationInputSchema = z.object({
  rounds: z.int().positive(),
  paths: diffScopePathsSchema,
  cases: z.array(
    z.union([
      z.object({ taskId: z.string().min(1), executionId: z.string().min(1) }),
      z.object({ taskId: z.string().min(1), caseId: z.string().min(1), version: z.int().positive() }),
    ]),
  ),
});
export type PerformanceOptimizationInput = z.infer<typeof performanceOptimizationInputSchema>;

export const performanceRoundSchema = z.object({
  round: z.int().positive(),
  archive: z.string(),
  exitCode: z.union([z.literal(0), z.literal(1)]),
  metrics: performanceMetricsSchema,
});
export type PerformanceRound = z.infer<typeof performanceRoundSchema>;

export const performanceRunSchema = z.object({
  commit: z.string(),
  rounds: z.array(performanceRoundSchema),
  command: z
    .object({ command: z.string(), passed: z.boolean(), output: z.string(), exitCode: z.number().nullable() })
    .nullable(),
  cases: z.array(
    z.object({
      id: z.string(),
      caseId: z.string(),
      version: z.number(),
      title: z.string(),
      status: z.enum(FunctionalTestStatus),
    }),
  ),
});
export type PerformanceRun = z.infer<typeof performanceRunSchema>;
