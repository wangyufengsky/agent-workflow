import { FUNCTIONAL_TEST_WORKFLOW_KEY, functionalTestReadOp, type ReplaySelection } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { COMPARISON_REPLAY_COPY as C } from '../../copy/comparison-replay.ts';
import { TestFollowUpCheckbox } from '../functional-testing/test-follow-up.tsx';
import { taskPagesQuery } from '../tasks/tasks.queries.ts';

export type ReplayChoice = { selection: ReplaySelection; label: string };
const keyOf = ({ taskId, caseId, version }: ReplaySelection) => `${taskId}:${caseId}:${version}`;

export function ComparisonReplayFields({
  projectId,
  picked,
  onChange,
}: {
  projectId: string;
  picked: ReplayChoice[];
  onChange: (choices: ReplayChoice[]) => void;
}) {
  const [source, setSource] = useState('');
  const [archived, setArchived] = useState(false);
  const tasks = useInfiniteQuery(taskPagesQuery({ projectId, ...(archived ? { archived } : {}) }));
  const snapshot = useQuery({
    queryKey: queryKeys.functionalTest(source),
    queryFn: () => callOperation(functionalTestReadOp, { taskId: source }),
    enabled: source !== '',
  });
  const cases = snapshot.data?.cases.filter((test) => test.replayScenario !== undefined);

  return (
    <details>
      <summary>
        {C.heading} · {picked.length}
      </summary>
      <div className="col">
        <p className="hint">
          {C.choose} {C.caseHint}
        </p>
        <TestFollowUpCheckbox
          label={C.archived}
          checked={archived}
          onChange={(value) => {
            setArchived(value);
            setSource('');
          }}
        />
        <label className="col">
          <span>{C.sourceTask}</span>
          <select className="select" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">{C.chooseSource}</option>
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
        {cases?.length === 0 && <p className="hint">{C.noCases}</p>}
        {cases?.map(({ id, title, version }) => {
          const selection = { taskId: source, caseId: id, version, oldId: null, newId: null };
          const key = keyOf(selection);
          const label = `${title} · v${version}`;
          if (picked.some((item) => keyOf(item.selection) === key)) return null;
          return (
            <TestFollowUpCheckbox
              key={key}
              label={label}
              checked={false}
              onChange={() => onChange([...picked, { selection, label }])}
            />
          );
        })}
        {picked.map(({ selection, label }) => {
          const key = keyOf(selection);
          const change = (side: 'oldId' | 'newId', value: string) =>
            onChange(
              picked.map((item) =>
                keyOf(item.selection) === key
                  ? { ...item, selection: { ...selection, [side]: value.trim() === '' ? null : value } }
                  : item,
              ),
            );
          return (
            <div key={key} className="col">
              <TestFollowUpCheckbox
                label={label}
                checked
                onChange={() => onChange(picked.filter((item) => keyOf(item.selection) !== key))}
              />
              <div className="row wrap">
                <label className="col">
                  {C.oldId}
                  <input
                    className="input"
                    value={selection.oldId ?? ''}
                    onChange={(e) => change('oldId', e.target.value)}
                  />
                </label>
                <label className="col">
                  {C.newId}
                  <input
                    className="input"
                    value={selection.newId ?? ''}
                    onChange={(e) => change('newId', e.target.value)}
                  />
                </label>
              </div>
            </div>
          );
        })}
      </div>
    </details>
  );
}
