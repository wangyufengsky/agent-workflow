import { InsightsPeriod, insightsDrillSchema, insightsPeriodSchema } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { z } from 'zod';
import { ROUTE_IDS } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { INSIGHTS_COPY as C, formatTokens } from '../../copy/insights.ts';
import { TASK_COPY } from '../../copy/tasks.ts';
import { DetailedInsights } from './detailed-insights.tsx';
import { insightsSummaryQuery } from './insights.queries.ts';
import { StatCard } from './stat-card.tsx';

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

/** Quality and usage (19 §3): three figures this week, with a link to the detailed breakdown. */
export function InsightsPage() {
  const route = getRouteApi(ROUTE_IDS.insights);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  if (search.details || search.period || search.drill) return <DetailedInsights />;
  return <InsightsSummary expand={() => void navigate({ search: { details: true } })} />;
}

function InsightsSummary({ expand }: { expand: () => void }) {
  const summary = useQuery(insightsSummaryQuery({ period: InsightsPeriod.Week }));
  return (
    <div className="page">
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{C.title}</h1>
          <p className="lede">{C.simpleLede}</p>
        </div>
      </div>
      {summary.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {summary.isError && <ErrorState error={summary.error} onRetry={() => void summary.refetch()} />}
      {summary.data !== undefined && (
        <div className="grid-3" data-testid="insights-simple">
          <StatCard label={C.completedHint} value={C.completed(summary.data.quality.ended.completed)} />
          <StatCard
            label={C.usedHint}
            value={C.used(formatTokens(summary.data.usage.tokensInput + summary.data.usage.tokensOutput))}
          />
          <StatCard label={C.interruptedHint} value={C.interrupted(summary.data.attention.interruptions)} />
        </div>
      )}
      <Button onClick={expand}>{TASK_COPY.showDetails}</Button>
    </div>
  );
}
