import { PERF_OPTIMIZE_WORKFLOW_KEY, type PerformanceDiagnosis, type PerformanceRun } from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { FUNCTIONAL_TEST_COPY } from '../../copy/functional-testing.ts';
import { PERFORMANCE_COPY as C } from '../../copy/tasks.ts';
import styles from './task-page.module.css';

function Statements({ statements }: { statements: readonly string[] }) {
  return (
    <ul>
      {[...new Set(statements)].map((statement) => (
        <li key={statement}>{statement}</li>
      ))}
    </ul>
  );
}

export function PerformanceReport({ diagnosis, projectId }: { diagnosis: PerformanceDiagnosis; projectId: string }) {
  const [experiment, setExperiment] = useState('');
  return (
    <section className={styles.block}>
      <h3 className="sec-t">{C.causes}</h3>
      {diagnosis.candidates.length === 0 && <p className="hint">{C.noCandidates}</p>}
      {diagnosis.candidates.map((candidate) => (
        <article key={JSON.stringify(candidate)}>
          <h4>{candidate.cause}</h4>
          <p className="label">{C.evidence}</p>
          <Statements statements={candidate.evidence} />
          {candidate.alternatives.length > 0 && (
            <>
              <p className="label">{C.alternatives}</p>
              <Statements statements={candidate.alternatives} />
            </>
          )}
        </article>
      ))}
      {diagnosis.additionalData.length > 0 && (
        <>
          <h3 className="sec-t">{C.additionalData}</h3>
          <Statements statements={diagnosis.additionalData} />
        </>
      )}
      {diagnosis.experiments !== undefined && diagnosis.experiments.length > 0 && (
        <>
          <h3 className="sec-t">{C.experiments}</h3>
          <label className="col">
            <span className="label">{C.experiment}</span>
            <select className="input" value={experiment} onChange={(event) => setExperiment(event.target.value)}>
              <option value="">{C.experiment}</option>
              {[...new Set(diagnosis.experiments)].map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          {experiment !== '' && (
            <Link
              className="btn primary"
              to={ROUTES.home}
              search={{ workflow: PERF_OPTIMIZE_WORKFLOW_KEY, projectId, requirement: experiment }}
            >
              {C.optimize}
            </Link>
          )}
        </>
      )}
    </section>
  );
}

const METRICS = [
  ['throughput', '吞吐量'],
  ['p95', 'P95'],
  ['p99', 'P99'],
  ['errorRate', '错误率'],
  ['backlogAfterDrain', '排空后积压'],
] as const;

const number = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 6 });
function stats(values: number[]) {
  if (values.length === 0) return '—';
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const deviation = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
  return `${number.format(mean)} ± ${number.format(deviation)}`;
}

export function PerformanceComparison({
  baseline,
  candidate,
}: {
  baseline: PerformanceRun;
  candidate: PerformanceRun;
}) {
  const columns = [
    { label: C.baseline, run: baseline },
    { label: C.candidate, run: candidate },
  ];
  return (
    <section className={styles.block}>
      <div className={styles.performanceScroll}>
        <table className={styles.performanceTable}>
          <caption className="sec-t">{C.metrics}</caption>
          <thead>
            <tr>
              <th scope="col">{C.indicator}</th>
              <th scope="col">{C.baseline}</th>
              <th scope="col">{C.candidate}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">{C.commit}</th>
              {columns.map(({ label, run }) => (
                <td key={label}>
                  <code>{run.commit.slice(0, 12)}</code>
                </td>
              ))}
            </tr>
            {METRICS.map(([key, label]) => (
              <tr key={key}>
                <th scope="row">
                  {label}
                  <br />
                  <small className="hint">{C.averageAndDeviation}</small>
                </th>
                {columns.map(({ label, run }) => (
                  <td key={label}>
                    {stats(run.rounds.flatMap(({ metrics }) => (metrics[key] === undefined ? [] : [metrics[key]])))}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tbody>
            {baseline.rounds.map((round, index) => {
              const matched = candidate.rounds[index];
              if (matched === undefined) return null;
              return (
                <tr key={round.round}>
                  <th scope="row">{C.round(round.round)}</th>
                  {[round, matched].map(({ archive, metrics, exitCode }) => (
                    <td key={archive}>
                      <strong>{exitCode === 0 ? C.thresholdMet : C.thresholdMissed}</strong>
                      <ul>
                        {METRICS.flatMap(([key, label]) =>
                          metrics[key] === undefined
                            ? []
                            : [
                                <li key={key}>
                                  {label} {number.format(metrics[key])}
                                </li>,
                              ],
                        )}
                      </ul>
                      {metrics.rawFiles !== undefined && metrics.rawFiles.length > 0 && (
                        <details>
                          <summary className="hint">{C.archived}</summary>
                          <code>{archive}</code>
                          <p className="hint">{metrics.rawFiles.join('、')}</p>
                        </details>
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="row wrap">
        <PerformanceBehavior title={C.baseline} run={baseline} />
        <PerformanceBehavior title={C.candidate} run={candidate} />
      </div>
    </section>
  );
}

export function PerformanceBehavior({ title, run }: { title: string; run: PerformanceRun }) {
  if (run.command === null && run.cases.length === 0) return null;
  return (
    <section>
      <h4>{title}</h4>
      {run.command !== null && (
        <details>
          <summary>
            <code>{run.command.command}</code> · {run.command.passed ? C.passed : C.failed}
          </summary>
          <pre className={styles.output}>{run.command.output}</pre>
        </details>
      )}
      {run.cases.length > 0 && (
        <ul>
          {run.cases.map(({ id, title, version, status }) => (
            <li key={id}>
              {title} · v{version} · {FUNCTIONAL_TEST_COPY.status[status]}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
