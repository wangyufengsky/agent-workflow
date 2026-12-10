import { FUNCTIONAL_TEST_WORKFLOW_KEY, functionalTestReadOp, type PerformanceOptimizationInput } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERFORMANCE_COPY as C } from '../../copy/tasks.ts';
import { TestFollowUpCheckbox } from '../functional-testing/test-follow-up.tsx';
import { taskPagesQuery } from '../tasks/tasks.queries.ts';

export function PerformanceOptimizationFields({
  projectId,
  onChange,
}: {
  projectId: string;
  onChange(value: PerformanceOptimizationInput | undefined): void;
}) {
  const [rounds, setRounds] = useState('');
  const [paths, setPaths] = useState('');
  const [source, setSource] = useState('');
  const [selected, setSelected] = useState<(PerformanceOptimizationInput['cases'][number] & { title: string })[]>([]);
  const tasks = useInfiniteQuery({ ...taskPagesQuery({ projectId }), enabled: projectId !== '' });
  const snapshot = useQuery({
    queryKey: ['performance-cases', source],
    queryFn: () => callOperation(functionalTestReadOp, { taskId: source }),
    enabled: source !== '',
  });
  function update(nextRounds: string, nextPaths: string, cases: typeof selected) {
    const count = Number(nextRounds);
    const globs = nextPaths
      .split('\n')
      .map((path) => path.trim())
      .filter(Boolean);
    onChange(
      Number.isSafeInteger(count) && count > 0 && globs.length > 0
        ? { rounds: count, paths: globs, cases: cases.map(({ taskId, executionId }) => ({ taskId, executionId })) }
        : undefined,
    );
  }
  function pick(taskId: string, executionId: string, title: string, checked: boolean) {
    const next = checked
      ? [...selected, { taskId, executionId, title }]
      : selected.filter((item) => item.executionId !== executionId);
    setSelected(next);
    update(rounds, paths, next);
  }
  const available = snapshot.data?.executions.filter(({ finishedAt }) => finishedAt !== null) ?? [];
  return (
    <div className="col">
      <label className="col">
        <span className="label">{C.rounds}</span>
        <input
          className="input"
          type="number"
          min={1}
          step={1}
          value={rounds}
          onChange={(e) => {
            setRounds(e.target.value);
            update(e.target.value, paths, selected);
          }}
        />
      </label>
      <label className="col">
        <span className="label">{C.allowedPaths}</span>
        <textarea
          className="textarea mono"
          rows={2}
          value={paths}
          onChange={(e) => {
            setPaths(e.target.value);
            update(rounds, e.target.value, selected);
          }}
        />
      </label>
      <details>
        <summary className="label">
          {C.cases} · {selected.length}
        </summary>
        <div className="col">
          {selected.map(({ taskId, executionId, title }) => (
            <TestFollowUpCheckbox
              key={executionId}
              label={title}
              checked
              onChange={() => pick(taskId, executionId, title, false)}
            />
          ))}
          <label className="col">
            <span className="label">{C.source}</span>
            <select className="input" value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">{C.noSource}</option>
              {tasks.data?.pages
                .flatMap(({ items }) => items.filter(({ workflow }) => workflow.key === FUNCTIONAL_TEST_WORKFLOW_KEY))
                .map(({ id, key, title }) => (
                  <option key={id} value={id}>
                    {key} · {title}
                  </option>
                ))}
            </select>
          </label>
          {tasks.hasNextPage && (
            <Button size="sm" pending={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>
              {COMMON_COPY.loadMore}
            </Button>
          )}
          {tasks.isError && <ErrorState error={tasks.error} />}
          {snapshot.isError && <ErrorState error={snapshot.error} />}
          {snapshot.data !== undefined && available.length === 0 && <p className="hint">{C.noCases}</p>}
          {available
            .filter(({ id }) => !selected.some(({ executionId }) => executionId === id))
            .map(({ id, caseId, version }) => {
              const definition = snapshot.data?.cases.find((item) => item.id === caseId && item.version === version);
              if (definition === undefined) return null;
              const title = `${definition.title} · v${version}`;
              return (
                <TestFollowUpCheckbox
                  key={id}
                  label={title}
                  checked={false}
                  onChange={(checked) => pick(source, id, title, checked)}
                />
              );
            })}
        </div>
      </details>
    </div>
  );
}
