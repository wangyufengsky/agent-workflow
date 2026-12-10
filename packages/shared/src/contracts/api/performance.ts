import { z } from 'zod';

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
