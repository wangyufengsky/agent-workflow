import type { ComparisonReport, TaskDetailDTO, TransactionRow } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { saveBytes } from '../../app/save-file.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { SYSTEM_COMPARISON_COPY as C } from '../../copy/system-comparison.ts';
import { comparisonMarkdown } from './comparison-markdown.ts';
import styles from './task-comparison.module.css';

function EvidenceList({ entries }: { entries: TransactionRow['evidence'] }) {
  return (
    <ul className={styles.sources}>
      {entries.map(({ side, path, line }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 保存的依据顺序固定，允许重复引用。
        <li key={index}>
          {C.sides[side]}{' '}
          <code>
            {path.split(/(?<=[/\\])/u).map((part, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 同一引用内允许重复目录名。
              <Fragment key={i}>
                {i > 0 && <wbr />}
                {part}
              </Fragment>
            ))}
            :{line}
          </code>
        </li>
      ))}
    </ul>
  );
}

export function TaskComparisonReport({ task, report }: { task: TaskDetailDTO; report: ComparisonReport }) {
  const [expanded, setExpanded] = useState<number>();
  const save = useMutation({
    mutationFn: () =>
      saveBytes(`${task.key}-${C.report}.md`, new TextEncoder().encode(comparisonMarkdown(task, report))),
  });
  const [verdict, setVerdict] = useState('');
  const [type, setType] = useState('');
  const rows = report.rows.filter(
    (row) => (verdict === '' || row.verdict === verdict) && (type === '' || row.evidenceType === type),
  );
  return (
    <section className={`col ${styles.report}`} aria-label={C.report}>
      <header className="row wrap">
        <h3 className="sec-t grow">{C.report}</h3>
        <Button size="sm" onClick={() => save.mutate()} pending={save.isPending}>
          {C.export}
        </Button>
      </header>
      <span className="hint">{C.location}</span>
      {save.isError && <ErrorState error={save.error} />}
      {save.data && (
        <span role="status" className="hint">
          {'path' in save.data ? C.savedAt(save.data.path) : 'downloaded' in save.data ? C.downloaded : ''}
        </span>
      )}
      <p>{C.scope(report.rows.length, report.totalRows)}</p>
      {task.result?.summary && (
        <details>
          <summary>{C.summary}</summary>
          <Markdown source={task.result.summary} />
        </details>
      )}
      {report.gaps.length > 0 && (
        <details>
          <summary>
            {C.gaps} · {report.gaps.length}
          </summary>
          <ul>
            {report.gaps.map((gap, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 已保存的缺口列表有序且可重复。
              <li key={index}>{gap}</li>
            ))}
          </ul>
        </details>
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
        <span className="hint">{C.showing(rows.length, report.rows.length)}</span>
      </div>
      <table className={`${styles.table} ${styles.reportTable}`} aria-label={C.report}>
        <thead>
          <tr>
            {[C.oldId, C.newId, C.status, C.verdict, C.evidenceType, C.actions].map((label) => (
              <th scope="col" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        {rows.map(({ row, transaction, verdict, evidenceType, reason, expectedBy, evidence, rule }) => (
          <tbody key={row}>
            <tr>
              <td data-label={C.oldId}>{transaction.oldId ?? C.missing}</td>
              <td data-label={C.newId}>{transaction.newId ?? C.missing}</td>
              <td data-label={C.status}>{C.mapping[transaction.status]}</td>
              <td data-label={C.verdict}>{C.verdicts[verdict]}</td>
              <td data-label={C.evidenceType}>{C.evidenceTypes[evidenceType]}</td>
              <td>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={expanded === row}
                  onClick={() => setExpanded(expanded === row ? undefined : row)}
                >
                  {expanded === row ? C.collapse : C.details}
                </Button>
              </td>
            </tr>
            {expanded === row && (
              <tr>
                <td colSpan={6} className={styles.detail}>
                  <strong>{C.mappingEvidence}</strong>
                  <EvidenceList entries={transaction.evidence} />
                  <strong>{C.rule}</strong>
                  <p>{rule.comparison}</p>
                  <EvidenceList entries={rule.evidence} />
                  <strong>{C.reason}</strong>
                  <p>{reason}</p>
                  {expectedBy && (
                    <p>
                      {C.basis[expectedBy.kind]} · {expectedBy.reference}
                    </p>
                  )}
                  <EvidenceList entries={evidence} />
                </td>
              </tr>
            )}
          </tbody>
        ))}
      </table>
      {rows.length === 0 && <p className="hint">{C.empty}</p>}
    </section>
  );
}
