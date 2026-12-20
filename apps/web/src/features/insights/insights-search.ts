import { insightsDrillSchema, insightsPeriodSchema } from '@aw/shared';
import { z } from 'zod';

/** `/insights` search (19 §3.2): the period, and the metric whose tasks the table shows. */
export const insightsSearchSchema = z.object({
  details: z.boolean().optional(),
  period: insightsPeriodSchema.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  drill: insightsDrillSchema.optional(),
  key: z.string().optional(),
});

export type InsightsSearch = z.infer<typeof insightsSearchSchema>;
