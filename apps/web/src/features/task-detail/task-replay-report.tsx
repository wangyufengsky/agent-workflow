import {
  comparisonReplayDispositionOp,
  comparisonReplayRepairOp,
  comparisonReplayRetestOp,
  ReplayDisposition,
  type ReplayEvidence,
  type TaskDetailDTO,
} from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMPARISON_REPLAY_COPY as C } from '../../copy/comparison-replay.ts';
import { TestFollowUpCheckbox } from '../functional-testing/test-follow-up.tsx';
import { taskQuery } from '../tasks/tasks.queries.ts';
import styles from './task-comparison.module.css';

type Report = NonNullable<TaskDetailDTO['comparisonReplayReport']>;
type Selection = { sceneId: string; path?: string };
type Side = ReplayEvidence[number]['old'];
const serial = (value: unknown) => (value === undefined ? C.missing : JSON.stringify(value, null, 2));

function ReplaySide({ label, side }: { label: string; side: Side }) {
  return (
    <div className="col">
      <strong>{label}</strong>
      {'error' in side ? (
        <p>{side.error}</p>
      ) : (
        <>
          {side.output.build !== undefined && (
            <span>
              {C.build} · {side.output.build}
            </span>
          )}
          <pre>{serial(side.output)}</pre>
        </>
      )}
    </div>
  );
}

function ReplayEvidenceTable({ taskId, report }: { taskId: string; report: Report }) {
  const [selected, setSelected] = useState<Selection[]>([]);
  const [ref, setRef] = useState('');
  const navigate = useNavigate();
  const client = useQueryClient();
  const { nodeId } = report;
  const seen = (sceneId: string, path?: string) =>
    selected.some((item) => item.sceneId === sceneId && item.path === path);
  const select = (entry: Selection, include: boolean) =>
    setSelected((current) =>
      include
        ? [...current, entry]
        : current.filter(({ sceneId, path }) => sceneId !== entry.sceneId || path !== entry.path),
    );
  const moved = ({ taskId }: { taskId: string }) => void navigate({ to: ROUTES.task, params: { taskId }, search: {} });
  const repair = useMutation({
    mutationFn: () =>
      callOperation(comparisonReplayRepairOp, {
        taskId,
        nodeId,
        selection: selected.filter(({ path }) => path !== undefined),
      }),
    onSuccess: moved,
  });
  const retest = useMutation({
    mutationFn: () => callOperation(comparisonReplayRetestOp, { taskId, nodeId, selection: selected, ref: ref.trim() }),
    onSuccess: moved,
  });
  const disposition = useMutation({
    mutationFn: (decision: ReplayDisposition) =>
      callOperation(comparisonReplayDispositionOp, { taskId, nodeId, disposition: decision }),
    onSuccess: () => client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
  });
  const failure = repair.error ?? retest.error ?? disposition.error;
  return (
    <div className="col">
      {report.evidence.map((scene) => {
        const { id, old, new: current, differences, scenario } = scene;
        const outcome =
          'error' in old || 'error' in current ? C.insufficient : differences.length > 0 ? C.different : C.passed;
        return (
          <section key={id} className="col">
            <h4>
              {scene.title} · v{scene.version} · {outcome}
            </h4>
            <TestFollowUpCheckbox
              label={C.retestScene}
              checked={seen(id)}
              onChange={(checked) => select({ sceneId: id }, checked)}
            />
            <div className="row wrap">
              {'output' in old && old.output.downstreamCalls !== undefined && (
                <span>
                  {C.old} · {C.callCount(old.output.downstreamCalls.length)}
                </span>
              )}
              {'output' in current && current.output.downstreamCalls !== undefined && (
                <span>
                  {C.new} · {C.callCount(current.output.downstreamCalls.length)}
                </span>
              )}
            </div>
            <details>
              <summary>{C.inspect}</summary>
              <div className="col">
                <ReplaySide label={C.old} side={old} />
                <ReplaySide label={C.new} side={current} />
                {scenario.ignore?.map(({ path, reason }) => (
                  <p key={path}>
                    {C.ignored} <code>{path}</code> · {reason}
                  </p>
                ))}
                {scenario.tolerances?.map(({ path, maxDelta, reason }) => (
                  <p key={path}>
                    {C.tolerance} <code>{path}</code> · {maxDelta} · {reason}
                  </p>
                ))}
              </div>
            </details>
            {differences.length > 0 && (
              <div className={styles.scroll}>
                <table className={`${styles.table} ${styles.replayTable}`}>
                  <thead>
                    <tr>
                      {[C.select, C.path, C.old, C.new, C.decision].map((label) => (
                        <th key={label} scope="col">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {differences.map(({ path, old, new: current }) => {
                      const previous = report.dispositions.find((item) => item.sceneId === id && item.path === path);
                      return (
                        <tr key={path}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={path}
                              checked={seen(id, path)}
                              onChange={(event) => select({ sceneId: id, path }, event.target.checked)}
                            />
                          </td>
                          <td>
                            <code>{path}</code>
                          </td>
                          <td>
                            <code>{serial(old)}</code>
                          </td>
                          <td>
                            <code>{serial(current)}</code>
                          </td>
                          <td>
                            <form
                              className="col"
                              onSubmit={(event) => {
                                event.preventDefault();
                                const data = new FormData(event.currentTarget);
                                const decision = data.get('decision');
                                const reason = data.get('reason');
                                if (
                                  (decision === ReplayDisposition.Accepted || decision === ReplayDisposition.Fix) &&
                                  typeof reason === 'string' &&
                                  reason.trim() !== ''
                                )
                                  disposition.mutate({ sceneId: id, path, decision, reason });
                              }}
                            >
                              <select
                                name="decision"
                                className="select"
                                aria-label={C.decision}
                                defaultValue={previous?.decision ?? ReplayDisposition.Accepted}
                              >
                                <option value={ReplayDisposition.Accepted}>{C.accepted}</option>
                                <option value={ReplayDisposition.Fix}>{C.fix}</option>
                              </select>
                              <input
                                name="reason"
                                className="input"
                                aria-label={C.reason}
                                required
                                defaultValue={previous?.reason}
                              />
                              <Button type="submit" size="sm" pending={disposition.isPending}>
                                {C.save}
                              </Button>
                              {previous !== undefined && (
                                <p className="hint">
                                  {previous.decision === ReplayDisposition.Accepted ? C.accepted : C.fix} ·{' '}
                                  {previous.reason}
                                </p>
                              )}
                            </form>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
      <div className="row wrap">
        <Button
          disabled={!selected.some(({ path }) => path !== undefined)}
          pending={repair.isPending}
          onClick={() => repair.mutate()}
        >
          {C.repair}
        </Button>
        <label className="col">
          {C.newRef}
          <input className="input mono" value={ref} onChange={(event) => setRef(event.target.value)} />
        </label>
        <Button
          disabled={selected.length === 0 || ref.trim() === ''}
          pending={retest.isPending}
          onClick={() => retest.mutate()}
        >
          {C.retest}
        </Button>
      </div>
      {failure !== null && <ErrorState error={failure} />}
    </div>
  );
}

export function TaskReplayReport({ task }: { task: TaskDetailDTO }) {
  const source = task.comparisonSourceReport;
  const report = task.comparisonReplayReport;
  return (
    <section className="col" aria-label={C.heading}>
      <h3 className="sec-t">{C.heading}</h3>
      {source !== undefined && (
        <div className="row wrap">
          <Link to={ROUTES.task} params={{ taskId: source.taskId }} search={{ node: source.nodeId, open: true }}>
            {C.sourceReport}
          </Link>
          <span>{C.staticCommit(source.staticCommit)}</span>
        </div>
      )}
      {report === undefined || report.evidence.length === 0 ? (
        <p className="hint">{C.notRun}</p>
      ) : (
        <ReplayEvidenceTable key={report.nodeId} taskId={task.id} report={report} />
      )}
    </section>
  );
}
