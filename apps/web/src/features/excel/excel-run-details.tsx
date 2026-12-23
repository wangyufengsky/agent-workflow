import { EXCEL_TEMPLATE_FILE, type ExcelReceipt } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCEL_COPY as C } from '../../copy/excel-script.ts';
import { SkillEditor } from '../skills/skill-editor.tsx';
import { encodeFile } from '../skills/skill-files.tsx';
import { skillsQuery } from '../skills/skills.queries.ts';
import styles from './excel.module.css';

/** 会话副本和文档任务的版本使用同一份本机核验记录。 */
export function ExcelRunDetails({ excel, projectId }: { excel: ExcelReceipt; projectId?: string | null | undefined }) {
  const [editing, setEditing] = useState(false);
  const library = useQuery({ ...skillsQuery, enabled: editing });
  const { template } = excel;
  const base = template.output.base;
  return (
    <div className={styles.run} data-testid="excel-run-details">
      <div className={styles.stats}>
        <span>{C.inputs(excel)}</span>
        <strong>{C.writes(excel.written)}</strong>
        <span data-error={excel.issues > 0}>{C.issues(excel.issues)}</span>
        <span>{C.duration(excel.elapsedMs)}</span>
      </div>
      {excel.counts.map((result) => (
        <span key={result.column}>{C.counts(result)}</span>
      ))}
      {excel.actions.map((a) => (
        <span key={a.id}>{C.action(a)}</span>
      ))}
      <details>
        <summary>{C.details}</summary>
        <div className={styles.body}>
          <span>
            {C.readback} · {C.revision(excel.scriptHash)} · {C.digest(excel.inputHash)}
          </span>
          {excel.structureOnly && <span>{C.local}</span>}
          <strong>{C.scope}</strong>
          {excel.inputs.map((a) => (
            <span key={a.source}>
              {a.source} · {C.input(a)} · {template.inputs[a.source]?.columns.join(', ')} · {a.firstRow}–{a.lastRow}
            </span>
          ))}
          <strong>{C.changes}</strong>
          {base && template.output.writeColumns.length > 0 && (
            <span>
              {template.inputs[base]?.sheet} · {template.output.writeColumns.join(', ')}
            </span>
          )}
          {excel.addedSheets.map((a) => (
            <span key={a.name}>{C.added(a.name, a.rows)}</span>
          ))}
          {excel.issueSamples.length > 0 && (
            <>
              <strong>{C.errorList(excel.issueSamples.length, excel.issues)}</strong>
              <ul className={styles.issues}>
                {excel.issueSamples.map(({ source, row, column, code, causes }, index) => (
                  <li key={[source, row, column, code, index].join('-')}>
                    {template.inputs[source]?.sheet} · {column}
                    {row} · {C.issue(code)}
                    {causes && C.causes(row, causes)}
                  </li>
                ))}
              </ul>
            </>
          )}
          <details>
            <summary>{C.checks}</summary>
            <pre>
              {JSON.stringify(
                { checks: template.checks, actions: template.actions, onRowError: template.onRowError },
                null,
                2,
              )}
            </pre>
          </details>
          <details>
            <summary>{C.script}</summary>
            <pre>{template.script}</pre>
          </details>
          {(Object.values(template.inputs).some((spec) => spec.toRow !== undefined) || template.checks.rowCount) && (
            <strong>{C.rangeNotice}</strong>
          )}
          <span>{C.review}</span>
          <div>
            <Button size="sm" onClick={() => setEditing(true)} pending={editing && library.isPending}>
              {C.skill}
            </Button>
          </div>
          {editing && library.isError && <ErrorState error={library.error} />}
        </div>
      </details>
      {editing && library.data && (
        <SkillEditor
          draft={{
            title: C.skillTitle,
            source: C.templateSource(excel),
            files: [{ path: EXCEL_TEMPLATE_FILE, data: encodeFile(JSON.stringify(template, null, 2)) }],
            ...(projectId && { projectId }),
          }}
          library={library.data}
          onClose={() => setEditing(false)}
          onSaved={() => setEditing(false)}
        />
      )}
    </div>
  );
}
