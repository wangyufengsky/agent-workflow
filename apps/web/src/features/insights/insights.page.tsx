import { InsightsDimension, InsightsPeriod, type InsightsSummaryDTO, type UsageTotals } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { ROUTE_IDS } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { BarChart, type BarSeries } from '../../components/charts/bar-chart.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon, type IconName } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { CONTEXT_COPY } from '../../copy/context.ts';
import {
  INSIGHTS_COPY as C,
  formatAverage,
  formatTokens,
  formatTokensShort,
  groupName,
  PERIOD_LABEL,
} from '../../copy/insights.ts';
import { TASK_COPY } from '../../copy/tasks.ts';
import { DetailedInsights } from './detailed-insights.tsx';
import styles from './insights.module.css';
import { insightsSummaryQuery } from './insights.queries.ts';
import type { StatTone } from './stat-card.tsx';

export { type InsightsSearch, insightsSearchSchema } from './insights-search.ts';

const INPUT: BarSeries = { name: C.tokensInput, tone: 's0' };
const OUTPUT: BarSeries = { name: C.tokensOutput, tone: 's1' };
const QUICK_PERIODS = [InsightsPeriod.Last7Days, InsightsPeriod.Last30Days, InsightsPeriod.Custom] as const;
const TOP_LIMIT = 3;
const totalTokens = (u: UsageTotals) => u.tokensInput + u.tokensOutput;

/** Quality and usage (19 §3): three figures this week, with a link to the detailed breakdown. */
export function InsightsPage() {
  const route = getRouteApi(ROUTE_IDS.insights);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  if (search.details || search.period || search.drill) return <DetailedInsights />;
  return (
    <InsightsSummary
      expand={() => void navigate({ search: { details: true } })}
      openPeriod={(period) => void navigate({ search: { details: true, period } })}
      openGroup={(dimension, key) =>
        void navigate({
          search: {
            details: true,
            period: InsightsPeriod.Week,
            drill: dimension,
            ...(key !== null ? { key } : {}),
          },
        })
      }
    />
  );
}

function InsightsSummary({
  expand,
  openPeriod,
  openGroup,
}: {
  expand: () => void;
  openPeriod: (period: InsightsPeriod) => void;
  openGroup: (dimension: InsightsDimension, key: string | null) => void;
}) {
  const summary = useQuery(insightsSummaryQuery({ period: InsightsPeriod.Week }));
  const data = summary.data;
  const hasActivity =
    data !== undefined &&
    (data.usage.attempts > 0 ||
      data.quality.ended.completed > 0 ||
      data.quality.ended.cancelled > 0 ||
      data.quality.ended.failed > 0 ||
      data.attention.interruptions > 0);

  return (
    <div className="page">
      <div className={`page-head ${styles.pageHead}`}>
        <div className="grow">
          <h1 className="title">{C.title}</h1>
          <p className="lede">{C.simpleLede}</p>
        </div>
        <div className={styles.headActions}>
          {data !== undefined && (
            <span className={styles.periodBadge}>
              <Icon name="clock" size="sm" />
              {data.period.from} {C.rangeSep} {data.period.to}
            </span>
          )}
          <Button icon="chart" onClick={expand}>
            {TASK_COPY.showDetails}
          </Button>
        </div>
      </div>

      {summary.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {summary.isError && <ErrorState error={summary.error} onRetry={() => void summary.refetch()} />}

      {data !== undefined && (
        <>
          <div className={styles.heroGrid} data-testid="insights-simple">
            <HeroCard
              tone="ok"
              icon="check"
              eyebrow={C.completedLabel}
              prefix={C.completedPrefix}
              figure={data.quality.ended.completed}
              suffix={C.completedSuffix}
              desc={C.completedHint}
              foot={C.completedBreakdown(data.quality.ended.cancelled, data.quality.ended.failed)}
            />
            <HeroCard
              tone="accent"
              icon="gauge"
              eyebrow={C.usedLabel}
              prefix={C.usedPrefix}
              figure={formatTokens(totalTokens(data.usage))}
              suffix={C.usedSuffix}
              desc={C.usedHint}
              foot={C.usedBreakdown(formatTokens(data.usage.tokensInput), formatTokens(data.usage.tokensOutput))}
              footMeta={C.sessionsCount(data.usage.attempts)}
            />
            <HeroCard
              tone="wait"
              icon="inbox"
              eyebrow={C.interruptedLabel}
              prefix={C.interruptedPrefix}
              figure={data.attention.interruptions}
              suffix={C.interruptedSuffix}
              desc={C.interruptedHint}
              foot={
                data.attention.interruptions === 0
                  ? C.interruptedZero
                  : C.interruptedAvg(formatAverage(data.quality.avgInterruptions))
              }
            />
          </div>

          {data.cache && <p className="hint">{CONTEXT_COPY.cacheLine(data.cache)}</p>}
          {hasActivity ? (
            <SummaryPreview data={data} expand={expand} openGroup={openGroup} />
          ) : (
            <div className={styles.emptyPanel}>
              <span className={styles.emptyIcon} aria-hidden="true">
                <Icon name="chart" size="lg" />
              </span>
              <h2 className={styles.emptyTitle}>{C.summaryEmptyTitle}</h2>
              <p className={styles.emptyBody}>{C.summaryEmptyBody}</p>
              <div className={styles.quickChips}>
                {QUICK_PERIODS.map((period) => (
                  <button key={period} type="button" className={styles.quickChip} onClick={() => openPeriod(period)}>
                    {PERIOD_LABEL[period]}
                    <Icon name="chevRight" size="sm" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function HeroCard({
  tone,
  icon,
  eyebrow,
  prefix,
  figure,
  suffix,
  desc,
  foot,
  footMeta,
}: {
  tone: StatTone;
  icon: IconName;
  eyebrow: string;
  prefix: string;
  figure: number | string;
  suffix: string;
  desc: string;
  foot: string;
  footMeta?: string;
}) {
  return (
    <div className={styles.heroCard} data-tone={tone}>
      <div className={styles.heroTop}>
        <span className={styles.heroIcon} aria-hidden="true">
          <Icon name={icon} />
        </span>
        <span className={styles.heroEyebrow}>{eyebrow}</span>
      </div>
      <div className={styles.heroMetric}>
        <span className={styles.heroPhrase}>{prefix}</span>
        <span className={styles.heroNum}>{figure}</span>
        <span className={styles.heroPhrase}>{suffix}</span>
      </div>
      <p className={styles.heroDesc}>{desc}</p>
      <div className={styles.heroFoot}>
        <span>{foot}</span>
        {footMeta !== undefined && <span className={styles.heroFootMeta}>{footMeta}</span>}
      </div>
    </div>
  );
}

function SummaryPreview({
  data,
  expand,
  openGroup,
}: {
  data: InsightsSummaryDTO;
  expand: () => void;
  openGroup: (dimension: InsightsDimension, key: string | null) => void;
}) {
  return (
    <div className={styles.previewGrid}>
      <section className={styles.surfaceCard} aria-label={C.summaryTrendTitle}>
        <div className="card-head">
          <h2 className="section-title grow">{C.summaryTrendTitle}</h2>
          <Button size="sm" variant="ghost" onClick={expand}>
            {C.summaryViewDetails}
            <Icon name="chevRight" size="sm" />
          </Button>
        </div>
        <div className="card-body">
          <BarChart
            label={C.summaryTrendTitle}
            series={[INPUT, OUTPUT]}
            days={data.days.map((d) => ({
              date: d.date,
              values: [
                { series: INPUT, value: d.tokensInput },
                { series: OUTPUT, value: d.tokensOutput },
              ],
            }))}
            format={formatTokens}
            formatAxis={formatTokensShort}
          />
        </div>
      </section>

      <section className={styles.surfaceCard} aria-label={C.summaryTopTitle}>
        <div className="card-head">
          <h2 className="section-title grow">{C.summaryTopTitle}</h2>
        </div>
        <div className="card-body">
          <div className={styles.topGroups}>
            <TopGroupList
              title={C.summaryTopModels}
              dimension={InsightsDimension.Model}
              tone="accent"
              groups={data.usage.groups[InsightsDimension.Model]}
              onOpen={openGroup}
            />
            <TopGroupList
              title={C.summaryTopProjects}
              dimension={InsightsDimension.Project}
              tone="done"
              groups={data.usage.groups[InsightsDimension.Project]}
              onOpen={openGroup}
            />
          </div>
        </div>
      </section>
    </div>
  );
}

function TopGroupList({
  title,
  dimension,
  tone,
  groups,
  onOpen,
}: {
  title: string;
  dimension: InsightsDimension;
  tone: StatTone;
  groups: InsightsSummaryDTO['usage']['groups'][InsightsDimension];
  onOpen: (dimension: InsightsDimension, key: string | null) => void;
}) {
  const top = [...groups].sort((a, b) => totalTokens(b) - totalTokens(a)).slice(0, TOP_LIMIT);
  const max = Math.max(1, ...top.map(totalTokens));
  return (
    <div className={styles.topGroupBlock} data-tone={tone}>
      <span className={styles.topGroupLabel}>{title}</span>
      {top.length === 0 ? (
        <p className="hint">{C.summaryTopEmpty}</p>
      ) : (
        <ul className={styles.topList}>
          {top.map((group) => {
            const value = totalTokens(group);
            return (
              <li key={String(group.key)}>
                <button type="button" className={styles.topRow} onClick={() => onOpen(dimension, group.key)}>
                  <span className={styles.topName}>{groupName(dimension, group.key, group.name)}</span>
                  <span className={styles.topValue}>{formatTokens(value)}</span>
                  <span className={styles.topTrack} aria-hidden="true">
                    <i style={{ width: `${(value / max) * 100}%` }} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
