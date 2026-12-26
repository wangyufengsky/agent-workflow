import { ErrorCode } from '@aw/shared';
import { ApiError } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { ERROR_COPY } from '../../copy/errors.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { isEditConflict } from './use-workbench-editor.ts';
import styles from './workbench.module.css';

export function EditFailure({ error, latest, retry }: { error: unknown; latest: string | undefined; retry(): void }) {
  if (!error) return null;
  const conflict = isEditConflict(error);
  const reason =
    error instanceof ApiError ? ERROR_COPY[conflict ? ErrorCode.WorkbenchEditConflict : error.code] : undefined;
  const invalid = error instanceof ApiError && error.code === ErrorCode.ValidationFailed;
  return (
    <div className={styles.editFailure}>
      <ErrorState
        error={error}
        message={invalid ? C.saveInvalid : C.saveFailed(reason)}
        {...(!conflict && { onRetry: retry })}
      />
      {conflict && latest !== undefined && (
        <details>
          <summary>{C.latest}</summary>
          <pre>{latest || C.emptyText}</pre>
          <button className="btn secondary sm" type="button" onClick={retry}>
            {C.saveMine}
          </button>
        </details>
      )}
    </div>
  );
}
