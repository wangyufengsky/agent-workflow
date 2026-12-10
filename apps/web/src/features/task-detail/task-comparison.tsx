import {
  type ComparisonReport,
  ComparisonSide,
  replayScenarioKey,
  type TaskDetailDTO,
  TransactionMapping,
  type TransactionRow,
} from '@aw/shared';
import { useRef, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { COMPARISON_REPLAY_COPY } from '../../copy/comparison-replay.ts';
import { SYSTEM_COMPARISON_COPY as C } from '../../copy/system-comparison.ts';
import { useAcceptNode, useRejectNode } from '../tasks/tasks.queries.ts';
import styles from './task-comparison.module.css';

type Evidence = TransactionRow['evidence'][number];
const blankEvidence: Evidence = { side: ComparisonSide.Old, path: '', line: 1 };

function EvidenceEditor({ entry, onChange }: { entry: Evidence; onChange: (entry: Evidence) => void }) {
  return (
    <div className={styles.evidence}>
      <select
        className="select"
        aria-label={C.sideLabel}
        value={entry.side}
        onChange={({ target }) =>
          onChange({ ...entry, side: target.value === ComparisonSide.Old ? ComparisonSide.Old : ComparisonSide.New })
        }
      >
        {Object.entries(C.sides).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <input
        className="input"
        aria-label={C.path}
        required
        value={entry.path}
        onChange={({ target }) => onChange({ ...entry, path: target.value })}
      />
      <input
        className="input"
        aria-label={C.line}
        type="number"
        min={1}
        required
        value={entry.line}
        onChange={({ target }) => onChange({ ...entry, line: Number(target.value) })}
      />
    </div>
  );
}

export function ComparisonReview({
  taskId: id,
  review: { nodeId, submittedAttempt, rows: proposed, replay },
}: {
  taskId: string;
  review: NonNullable<TaskDetailDTO['comparisonReview']>;
}) {
  const [rows, setRows] = useState(() => proposed.map((row, key) => ({ row, key, included: true })));
  const nextRowKey = useRef(proposed.length);
  const available = rows.flatMap(({ included, key, row }, index) =>
    included ? [{ key, row, number: index + 1 }] : [],
  );
  const selectedRows = available.map(({ number }) => number);
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const binding = (sceneId: string) => {
    const key = bindings[sceneId];
    return key === 'omit' || available.some((row) => String(row.key) === key) ? key : 'auto';
  };
  const [feedback, setFeedback] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const accept = useAcceptNode();
  const reject = useRejectNode();
  const pending = accept.isPending || reject.isPending;
  const update = (key: number, changes: Partial<TransactionRow>) =>
    setRows((current) =>
      current.map((draft) => (draft.key === key ? { ...draft, row: { ...draft.row, ...changes } } : draft)),
    );
  const add = () => {
    const key = nextRowKey.current++;
    const row = { oldId: null, newId: null, status: TransactionMapping.Pending, evidence: [blankEvidence] };
    setRows((current) => [...current, { key, row, included: true }]);
  };
  return (
    <Panel solid>
      <h2 className="sec-t">{C.review}</h2>
      {replay === undefined ? (
        <p className="hint">{COMPARISON_REPLAY_COPY.notRun}</p>
      ) : (
        <details>
          <summary>
            {COMPARISON_REPLAY_COPY.scenes} · {replay.length}
          </summary>
          <p className="hint">{COMPARISON_REPLAY_COPY.matchHint}</p>
          <div className="col">
            {replay.map((scene) => {
              const sceneId = replayScenarioKey(scene);
              return (
                <label className="col" key={sceneId}>
                  {scene.title} · v{scene.version} · {scene.oldId ?? C.missing} → {scene.newId ?? C.missing}
                  <select
                    className="select"
                    value={binding(sceneId)}
                    onChange={({ target }) => setBindings((current) => ({ ...current, [sceneId]: target.value }))}
                  >
                    <option value="auto">{COMPARISON_REPLAY_COPY.automaticBinding}</option>
                    <option value="omit">{COMPARISON_REPLAY_COPY.omitScene}</option>
                    {available.map(({ key, row, number }) => (
                      <option key={key} value={String(key)}>
                        {COMPARISON_REPLAY_COPY.transactionBinding(
                          number,
                          row.oldId ?? C.missing,
                          row.newId ?? C.missing,
                        )}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>
        </details>
      )}
      <form
        className="col"
        onSubmit={(event) => {
          event.preventDefault();
          accept.mutate({
            id,
            nodeId,
            comparison: {
              rows: rows.map(({ row }) => row),
              selectedRows,
              submittedAttempt,
              ...(replay === undefined
                ? {}
                : {
                    replayBindings: replay.flatMap<{ sceneId: string; row: number | null }>((scene) => {
                      const sceneId = replayScenarioKey(scene);
                      const key = binding(sceneId);
                      if (key === 'omit') return [{ sceneId, row: null }];
                      const number = available.find((row) => String(row.key) === key)?.number;
                      return number === undefined ? [] : [{ sceneId, row: number }];
                    }),
                  }),
            },
          });
        }}
      >
        <div className={styles.scroll}>
          <table className={styles.table} aria-label={C.review}>
            <thead>
              <tr>
                {[C.include, C.oldId, C.newId, C.status, C.evidence, C.actions].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ row, key, included }) => (
                <tr key={key}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={C.include}
                      checked={included}
                      onChange={({ target }) =>
                        setRows((current) =>
                          current.map((draft) => (draft.key === key ? { ...draft, included: target.checked } : draft)),
                        )
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      aria-label={C.oldId}
                      value={row.oldId ?? ''}
                      onChange={({ target }) => update(key, { oldId: target.value === '' ? null : target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      aria-label={C.newId}
                      value={row.newId ?? ''}
                      onChange={({ target }) => update(key, { newId: target.value === '' ? null : target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className={`select ${styles.mapping}`}
                      aria-label={C.status}
                      value={row.status}
                      onChange={({ target }) => {
                        const status = Object.values(TransactionMapping).find((value) => value === target.value);
                        if (status !== undefined) update(key, { status });
                      }}
                    >
                      {Object.entries(C.mapping).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {row.evidence.map((entry, i) => (
                      <EvidenceEditor
                        // biome-ignore lint/suspicious/noArrayIndexKey: 依据只就地编辑，顺序固定。
                        key={i}
                        entry={entry}
                        onChange={(value) =>
                          update(key, { evidence: row.evidence.map((original, j) => (i === j ? value : original)) })
                        }
                      />
                    ))}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => update(key, { evidence: [...row.evidence, blankEvidence] })}
                    >
                      {C.addEvidence}
                    </Button>
                  </td>
                  <td>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => setRows((current) => current.filter((draft) => draft.key !== key))}
                    >
                      {C.removeRow}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <Button type="button" size="sm" disabled={pending} onClick={add}>
            {C.addRow}
          </Button>
        </div>
        {rejecting && (
          <textarea
            className="textarea"
            aria-label={C.feedback}
            placeholder={C.feedback}
            value={feedback}
            onChange={({ target }) => setFeedback(target.value)}
          />
        )}
        <div className="row wrap">
          <Button
            type="submit"
            variant="primary"
            pending={accept.isPending}
            disabled={pending || (rows.length > 0 && selectedRows.length === 0)}
          >
            {C.confirm}
          </Button>
          <Button
            type="button"
            pending={reject.isPending}
            disabled={pending || (rejecting && feedback.trim() === '')}
            onClick={() => {
              if (!rejecting) setRejecting(true);
              else reject.mutate({ id, nodeId, feedback: feedback.trim() });
            }}
          >
            {C.reject}
          </Button>
          <span className="hint">{C.scope(selectedRows.length, rows.length)}</span>
        </div>
        {accept.isError && <ErrorState error={accept.error} />}
        {reject.isError && <ErrorState error={reject.error} />}
      </form>
    </Panel>
  );
}

function EvidenceList({ entries }: { entries: Evidence[] }) {
  return (
    <ul className={styles.sources}>
      {entries.map(({ side, path, line }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 保存的依据顺序固定，允许重复引用。
        <li key={index}>
          {C.sides[side]}{' '}
          <code>
            {path}:{line}
          </code>
        </li>
      ))}
    </ul>
  );
}

export function TaskComparisonReport({ report }: { report: ComparisonReport }) {
  const [verdict, setVerdict] = useState('');
  const [type, setType] = useState('');
  const rows = report.rows.filter(
    (row) => (verdict === '' || row.verdict === verdict) && (type === '' || row.evidenceType === type),
  );
  return (
    <section className="col" aria-label={C.report}>
      <h3 className="sec-t">{C.report}</h3>
      <p>{C.scope(report.rows.length, report.totalRows)}</p>
      {report.gaps.length > 0 && (
        <p>
          {C.gaps} · {report.gaps.join('；')}
        </p>
      )}
      <div className={`row wrap ${styles.filters}`}>
        <label className="row">
          {C.verdict}{' '}
          <select className="select" value={verdict} onChange={({ target }) => setVerdict(target.value)}>
            <option value="">{C.all}</option>
            {Object.entries(C.verdicts).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="row">
          {C.evidenceType}{' '}
          <select className="select" value={type} onChange={({ target }) => setType(target.value)}>
            <option value="">{C.all}</option>
            {Object.entries(C.evidenceTypes).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className={styles.scroll}>
        <table className={styles.table} aria-label={C.report}>
          <thead>
            <tr>
              {[C.oldId, C.newId, C.status, C.rule, C.verdict, C.evidenceType, C.reason].map((label) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ row, transaction, verdict, evidenceType, reason, expectedBy, evidence, rule }) => (
              <tr key={row}>
                <td>{transaction.oldId ?? C.missing}</td>
                <td>{transaction.newId ?? C.missing}</td>
                <td>
                  {C.mapping[transaction.status]}
                  <EvidenceList entries={transaction.evidence} />
                </td>
                <td>
                  {rule.comparison}
                  <EvidenceList entries={rule.evidence} />
                </td>
                <td>{C.verdicts[verdict]}</td>
                <td>{C.evidenceTypes[evidenceType]}</td>
                <td>
                  {reason}
                  {expectedBy !== undefined && (
                    <p>
                      {C.basis[expectedBy.kind]} · {expectedBy.reference}
                    </p>
                  )}
                  <EvidenceList entries={evidence} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p className="hint">{C.empty}</p>}
    </section>
  );
}
