import { MCP_CALL_ARG, MCP_SESSION_ARG } from '@aw/shared';
import { createContext, useContext, useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { actionGroupSummary, STREAM_COPY as C, toolActionDelta, toolActionText } from '../../copy/attempts.ts';
import { isDatabaseInvestigationTool } from '../databases/database-investigation-evidence.tsx';
import { DatabaseInvestigationPayload } from '../databases/database-investigation-payload.tsx';
import { attemptFileUrl, useImage } from '../preview/preview.queries.ts';
import styles from './stream.module.css';
import type { StreamAction } from './stream-items.ts';

/** The attempt whose stream this is: its browser actions' frames are read from it (29 §8.3). */
export const StreamAttemptContext = createContext<{ id: string; taskId: string | null } | null>(null);

function Frame({ attemptId, file, alt }: { attemptId: string; file: string; alt: string }) {
  const src = useImage(attemptFileUrl(attemptId, file));
  return src === null ? null : <img className={styles.frame} src={src} alt={alt} />;
}

/** The input as the model gave it: the session id the bridge plugin adds is plumbing. */
const rawInput = (input: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(Object.entries(input).filter(([key]) => key !== MCP_SESSION_ARG && key !== MCP_CALL_ARG)),
    null,
    2,
  );

function Mark({ state }: { state: StreamAction['state'] }) {
  return (
    <span className={styles.actionMark} role="img" aria-label={C.state[state]}>
      {state === 'running' ? (
        <span className={styles.pulse} />
      ) : (
        <Icon name={state === 'ok' ? 'check' : state === 'failed' ? 'x' : 'stop'} size="sm" />
      )}
    </span>
  );
}

/**
 * One tool call as one line (25 §4.3): its outcome, the verb, what it works on and the lines an edit changed. A failed
 * call opens to its error; in the expanded view every call opens to the internal tool name and the raw input and output.
 */
export function ActionBar({ item, detailed }: { item: StreamAction; detailed: boolean }) {
  const [open, setOpen] = useState(false);
  const { verb, subject } = toolActionText(item.action);
  const delta = toolActionDelta(item.action);
  const attempt = useContext(StreamAttemptContext);
  const attemptId = attempt?.id ?? null;
  const frame = attemptId === null ? undefined : item.frame;
  // A browser action opens to what the page showed after it (29 §8.3).
  const investigates = isDatabaseInvestigationTool(item.tool);
  const expandable = detailed || item.state === 'failed' || frame !== undefined || investigates;
  const head = (
    <>
      <Mark state={item.state} />
      <span className={item.state === 'running' ? `${styles.verb} shimmer` : styles.verb}>{verb}</span>
      {subject !== '' && (
        <span className={styles.subject} title={subject}>
          {subject}
        </span>
      )}
      {delta !== undefined && (
        <span className={styles.delta}>
          <span className={styles.added}>+{delta.added}</span> <span className={styles.removed}>−{delta.removed}</span>
        </span>
      )}
      {item.state === 'failed' && <span className={styles.failedNote}>{C.failedNote}</span>}
    </>
  );
  if (!expandable)
    return (
      <div className={styles.action} data-state={item.state} data-testid="stream-action">
        <div className={styles.actionHead}>{head}</div>
      </div>
    );
  return (
    <div className={styles.action} data-state={item.state} data-testid="stream-action">
      <button type="button" className={styles.actionHead} aria-expanded={open} onClick={() => setOpen(!open)}>
        {head}
        <span className={styles.chevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </button>
      {open && (
        <div className={styles.actionBody}>
          {frame !== undefined && attemptId !== null && (
            <Frame attemptId={attemptId} file={frame} alt={`${C.frame} · ${verb} ${subject}`} />
          )}
          {investigates && (
            <DatabaseInvestigationPayload
              owner={attempt?.taskId == null ? undefined : { kind: 'task', id: attempt.taskId, attemptId: attempt.id }}
              input={item.input}
              startedAt={item.startedAt}
              active={item.state === 'running'}
              output={item.state === 'ok' ? item.output : undefined}
              error={item.state === 'failed' ? item.output : undefined}
            />
          )}
          {detailed && !investigates && (
            <>
              <span className={styles.rawLabel}>
                {C.toolName} <span className="mono">{item.tool}</span> · {C.input}
              </span>
              <pre className={styles.raw}>{rawInput(item.input)}</pre>
              {item.output !== undefined && item.output !== '' && <span className={styles.rawLabel}>{C.output}</span>}
            </>
          )}
          {item.output !== undefined &&
            item.output !== '' &&
            !investigates &&
            (detailed || item.state === 'failed') && (
              <pre className={styles.raw} data-failed={item.state === 'failed'}>
                {item.output}
              </pre>
            )}
        </div>
      )}
    </div>
  );
}

/** Calls in a row of an ended stream, folded into one line; a group with a failed call starts open. */
export function ActionGroup({ actions, detailed }: { actions: StreamAction[]; detailed: boolean }) {
  const [open, setOpen] = useState(() => actions.some((a) => a.state === 'failed'));
  return (
    <div className={styles.group} data-testid="stream-group">
      <button type="button" className={styles.groupHead} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={styles.chevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
        <span className={styles.groupIcon} aria-hidden="true">
          <Icon name="layers" size="sm" />
        </span>
        <span>{actionGroupSummary(actions)}</span>
      </button>
      {open && (
        <div className={styles.groupBody}>
          {actions.map((a) => (
            <ActionBar key={a.key} item={a} detailed={detailed} />
          ))}
        </div>
      )}
    </div>
  );
}
