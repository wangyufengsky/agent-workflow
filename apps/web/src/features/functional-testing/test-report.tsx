import {
  DeliveryStrategy,
  type FunctionalTestEvent,
  type FunctionalTestReport,
  FunctionalTestStatus,
  functionalTestReadOp,
  type TaskDetailDTO,
  TaskStatus,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { saveBytes } from '../../app/save-file.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { DELIVERY_COPY } from '../../copy/delivery.ts';
import { FUNCTIONAL_TEST_COPY as C } from '../../copy/functional-testing.ts';
import { SourceEntry } from '../assistant/source-entry.tsx';
import { useDeliver } from '../tasks/tasks.queries.ts';
import { failureServices } from './failure-services.tsx';
import styles from './functional-test.module.css';
import { TestFollowUp, TestFollowUpCheckbox } from './test-follow-up.tsx';

function RunComparison({
  report,
  sourceId,
  executionIds,
}: {
  report: FunctionalTestReport;
  sourceId: string;
  executionIds: string[];
}) {
  const original = useQuery({
    queryKey: ['functional-test-comparison', sourceId],
    queryFn: () => callOperation(functionalTestReadOp, { taskId: sourceId }),
  });
  if (original.isError) return <ErrorState error={original.error} onRetry={() => void original.refetch()} />;
  if (original.data === undefined) return null;
  const snapshot = original.data;
  const previous = snapshot.executions.filter(({ id }) => executionIds.includes(id));
  return (
    <section className="col" aria-label={C.comparison}>
      <h3>{C.comparison}</h3>
      <ul className={styles.items}>
        {previous.map((execution) => {
          const current = report.items.find(
            ({ caseId, version }) => caseId === execution.caseId && version === execution.version,
          );
          const baseline = snapshot.runs.find(({ id }) => id === execution.runId)?.environment.baseline;
          return (
            <li key={execution.id} className="row wrap">
              <span>
                {current?.number ?? execution.caseId} · {C.version(execution.version)}
              </span>
              <span>
                {C.originalResult(C.status[execution.status])} · {baseline ?? C.baselineUnverified}
              </span>
              <span>{C.retestResult(current === undefined ? C.status.not_run : C.status[current.status])}</span>
              <Link
                className="btn sm"
                to={ROUTES.task}
                params={{ taskId: sourceId }}
                search={{ view: 'result', testExecution: execution.id }}
              >
                {C.originalEvidence}
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function TestReport({
  initialVersion,
  task,
  reports,
  events,
  onEvidence,
}: {
  task: TaskDetailDTO;
  initialVersion: number | undefined;
  reports: readonly FunctionalTestReport[];
  events: readonly FunctionalTestEvent[];
  onEvidence: (caseId: string, executionId: string) => void;
}) {
  const [version, setVersion] = useState<number | undefined>(initialVersion);
  const finish = useDeliver();
  const [selected, setSelected] = useState<string[]>();
  const report = version === undefined ? reports.at(-1) : reports.find((item) => item.version === version);
  const exportFile = useMutation({
    mutationFn: (item: FunctionalTestReport) =>
      saveBytes(`${task.key}-${item.runId}-v${item.version}.md`, new TextEncoder().encode(item.markdown)),
  });
  if (report === undefined) return <p className="hint">{C.noReport}</p>;
  const origin = task.testLinks?.find(({ taskId, kind }) => taskId === task.id && kind === 'rerun');
  const failed = report.items.filter((item) => item.status === FunctionalTestStatus.Failed);
  const failures = new Map(
    failed.map(({ executionId }) => [
      executionId,
      [
        ...failureServices(
          events.filter((event) => event.runId === report.runId && event.executionId === executionId),
        ).values(),
      ]
        .map(({ service }) => service)
        .join('、'),
    ]),
  );
  const firstFailure = failed.length === 1 ? failed[0]?.executionId : undefined;
  const checkedIds = selected ?? (firstFailure == null ? [] : [firstFailure]);
  const selectedFailures = failed.flatMap(({ executionId }) =>
    executionId !== null && checkedIds.includes(executionId) ? [executionId] : [],
  );
  return (
    <section className={`${styles.panel} ${styles.reportPaper}`} aria-label={C.report}>
      <header className="row wrap">
        <h2 className="grow">{C.report}</h2>
        {reports.length > 1 && (
          <select
            className="input"
            aria-label={C.revision}
            value={report.version}
            onChange={(event) => {
              setVersion(Number(event.target.value));
              setSelected(undefined);
            }}
          >
            {reports.map((item) => (
              <option value={item.version} key={item.version}>
                {C.version(item.version)}
              </option>
            ))}
          </select>
        )}
        <Button size="sm" pending={exportFile.isPending} onClick={() => exportFile.mutate(report)}>
          {C.export}
        </Button>
      </header>
      {exportFile.isError && <ErrorState error={exportFile.error} />}
      {finish.isError && <ErrorState error={finish.error} />}
      <Markdown source={report.markdown} />
      {origin !== undefined && (
        <RunComparison report={report} sourceId={origin.sourceId} executionIds={origin.executionIds} />
      )}
      {report.items.some(({ executionId }) => executionId !== null) && (
        <ul className={styles.items}>
          {report.items.map(
            ({ caseId, executionId, number, title, status, version }) =>
              executionId !== null && (
                <li key={executionId} className="row wrap">
                  {status === FunctionalTestStatus.Failed && (
                    <TestFollowUpCheckbox
                      label={C.includeRepair(number)}
                      checked={checkedIds.includes(executionId)}
                      onChange={(checked) =>
                        setSelected(
                          checked ? [...checkedIds, executionId] : checkedIds.filter((id) => id !== executionId),
                        )
                      }
                    />
                  )}
                  <span>
                    {number} · {title} · {C.version(version)} · {C.status[status]}
                  </span>
                  {failures.get(executionId) && (
                    <small>
                      {C.failureService} · {failures.get(executionId)}
                    </small>
                  )}
                  {status === FunctionalTestStatus.Failed && (
                    <SourceEntry
                      source={{ kind: 'execution', id: task.id, executionId, reportVersion: report.version }}
                      anchor={'execution-' + executionId}
                    />
                  )}
                  <Button size="sm" onClick={() => onEvidence(caseId, executionId)}>
                    {C.evidence}
                  </Button>
                </li>
              ),
          )}
        </ul>
      )}
      {failed.length > 0 && <TestFollowUp task={task} executionIds={selectedFailures} />}
      {task.status === TaskStatus.Review && (
        <div className="row">
          <Button
            variant="primary"
            pending={finish.isPending}
            onClick={() => finish.mutate({ id: task.id, strategy: DeliveryStrategy.ReportOnly })}
          >
            {DELIVERY_COPY.complete}
          </Button>
        </div>
      )}
    </section>
  );
}
