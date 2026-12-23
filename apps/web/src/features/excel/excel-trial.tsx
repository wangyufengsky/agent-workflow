import { excelScriptOutputSchema } from '@aw/shared';
import { EXCEL_COPY as C } from '../../copy/excel-script.ts';
import styles from './excel.module.css';

/** 工具日志有大小上限。只有完整的预览回执才渲染为表格，原始记录仍保留。 */
export function ExcelTrial({ output }: { output: string }) {
  let raw: unknown;
  try {
    raw = JSON.parse(output);
  } catch {
    return null;
  }
  const parsed = excelScriptOutputSchema.safeParse(raw);
  if (!parsed.success) return null;
  const info = parsed.data;
  if (info.status !== 'preview' && info.status !== 'prepared') return null;
  return (
    <div className={styles.run}>
      <strong>{info.status === 'prepared' ? C.prepared : C.preview}</strong>
      {info.inputs.map((input) => (
        <span key={input.source}>{C.input(input)}</span>
      ))}
      {info.counts.map((result) => (
        <span key={result.column}>{C.counts(result)}</span>
      ))}
      {info.actions.map((action) => (
        <span key={action.id}>{C.action(action)}</span>
      ))}
      {info.status === 'preview' && (
        <span>
          {C.writes(info.written)} · {C.issues(info.issues)}
        </span>
      )}
      {info.samples && info.samples.length > 0 && (
        <table className={styles.samples}>
          <thead>
            <tr>
              <th>{C.cell}</th>
              <th>{C.before}</th>
              <th>{C.after}</th>
            </tr>
          </thead>
          <tbody>
            {info.samples.map((sample) => (
              <tr key={`${sample.sheet}!${sample.cell}`}>
                <td>
                  {sample.sheet} · {sample.cell}
                </td>
                <td>{sample.before}</td>
                <td>{sample.after}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
