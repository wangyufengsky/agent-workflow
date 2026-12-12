import { InsightsPeriod } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { INSIGHTS_COPY as C, formatTokens } from '../../copy/insights.ts';
import { insightsSummaryQuery } from './insights.queries.ts';

/** The three weekly figures above the task list link to「质量与用量」(38 C1, D158). */
export function WeekSummaryLine() {
  const summary = useQuery(insightsSummaryQuery({ period: InsightsPeriod.Week }));
  if (summary.data === undefined) return null;
  const { quality, usage, attention } = summary.data;
  return (
    <p className="hint" data-testid="week-summary">
      <Link to={ROUTES.insights}>{C.thisWeek}</Link>
      {' · '}
      {[
        C.completed(quality.ended.completed),
        C.used(formatTokens(usage.tokensInput + usage.tokensOutput)),
        C.interrupted(attention.interruptions),
      ].join(' · ')}
    </p>
  );
}
