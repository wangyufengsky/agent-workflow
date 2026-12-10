import { FUNCTIONAL_TEST_WORKFLOW_KEY, functionalTestReadOp, type PerformanceOptimizationInput } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { FUNCTIONAL_TEST_COPY } from '../../copy/functional-testing.ts';
import { PERFORMANCE_COPY as C, TASKS_COPY } from '../../copy/tasks.ts';
import { TestFollowUpCheckbox } from '../functional-testing/test-follow-up.tsx';
import { taskPagesQuery } from '../tasks/tasks.queries.ts';

type SourceChoice = {
  key: string;
  title: string;
  selection: PerformanceOptimizationInput['cases'][number];
};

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
  const [archived, setArchived] = useState(false);
  const [selected, setSelected] = useState<SourceChoice[]>([]);
  const tasks = useInfiniteQuery({
    ...taskPagesQuery({ projectId, ...(archived ? { archived } : {}) }),
    enabled: projectId !== '',
  });
  const snapshot = useQuery({
    queryKey: queryKeys.functionalTest(source),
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
        ? { rounds: count, paths: globs, cases: cases.map(({ selection }) => selection) }
        : undefined,
    );
  }
  function pick(choice: SourceChoice, checked: boolean) {
    const next = checked ? [...selected, choice] : selected.filter(({ key }) => key !== choice.key);
    setSelected(next);
    update(rounds, paths, next);
  }
  const choices: SourceChoice[] = [];
  const data = snapshot.data;
  if (data !== undefined) {
    const executed = data.executions.filter(({ finishedAt }) => finishedAt !== null);
    executed.forEach(({ id, caseId, version, status }, index) => {
      const definition = data.cases.find((item) => item.id === caseId && item.version === version);
      if (definition === undefined) return;
      const label = FUNCTIONAL_TEST_COPY.executionLabel(index + 1, version, FUNCTIONAL_TEST_COPY.status[status]);
      choices.push({
        key: `${source}:${id}`,
        title: `${definition.title} · ${label}`,
        selection: { taskId: source, executionId: id },
      });
    });
    for (const { id, version, title } of data.cases) {
      if (executed.some(({ caseId, version: revision }) => caseId === id && revision === version)) continue;
      choices.push({
        key: `${source}:${id}:${version}`,
        title: C.savedVersion(title, version),
        selection: { taskId: source, caseId: id, version },
      });
    }
  }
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
          {selected.map((choice) => (
            <TestFollowUpCheckbox key={choice.key} label={choice.title} checked onChange={() => pick(choice, false)} />
          ))}
          <TestFollowUpCheckbox
            label={TASKS_COPY.archivedFilter}
            checked={archived}
            onChange={(value) => {
              setArchived(value);
              setSource('');
            }}
          />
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
          {data !== undefined && choices.length === 0 && <p className="hint">{C.noCases}</p>}
          {choices
            .filter((choice) => !selected.some(({ key }) => key === choice.key))
            .map((choice) => (
              <TestFollowUpCheckbox
                key={choice.key}
                label={choice.title}
                checked={false}
                onChange={(checked) => pick(choice, checked)}
              />
            ))}
        </div>
      </details>
    </div>
  );
}
