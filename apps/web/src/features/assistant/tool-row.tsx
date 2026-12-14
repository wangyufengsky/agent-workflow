import {
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  OperationRisk,
  type TranscriptEntry,
  type TranscriptEntryKind,
} from '@aw/shared';
import { Icon, type IconName } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { isDatabaseInvestigationTool } from '../databases/database-investigation-evidence.tsx';
import { DatabaseInvestigationPayload } from '../databases/database-investigation-payload.tsx';
import styles from './cards.module.css';
import { FileLink } from './conversation-links.tsx';
import { InputSummary } from './input-summary.tsx';
import { describeTool } from './tool-label.ts';

type ToolCall = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;
export type ToolResult = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>;

type RowState = 'running' | 'done' | 'failed' | 'stopped';
const STATE_ICON: Record<Exclude<RowState, 'running'>, IconName> = { done: 'check', failed: 'alert', stopped: 'stop' };

/** 委派详情和子会话仅展示工具用途和真实状态。参数与输出可能包含未公开的资料。 */
export function DelegatedTool({
  tool,
  status,
  busy,
}: {
  tool: string;
  status: ToolResult['data']['status'] | undefined;
  busy: boolean;
}) {
  const state = COLLABORATION_COPY.state;
  return (
    <span className="hint">
      {describeTool(tool, {}).title} ·{' '}
      {status === 'error'
        ? state.failed
        : status === 'completed'
          ? state.completed
          : busy
            ? state.running
            : state.aborted}
    </span>
  );
}

/** The input as the model gave it: the session id the bridge plugin adds is plumbing (15 §2). */
const rawInput = (input: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(Object.entries(input).filter(([key]) => key !== MCP_SESSION_ARG && key !== MCP_CALL_ARG)),
    null,
    2,
  );

/** 工具默认折叠。展开可核对真实名称、输入与返回值。 */
export function ToolRow({
  call,
  conversationId,
  result,
  busy,
}: {
  call: ToolCall;
  conversationId?: string;
  result: ToolResult | undefined;
  /** The conversation is still working: a call without a result runs rather than was stopped. */
  busy: boolean;
}) {
  const { tool, input } = call.data;
  const info = describeTool(tool, input);
  const path = input.filePath ?? input.path;
  const state: RowState =
    result === undefined ? (busy ? 'running' : 'stopped') : result.data.status === 'error' ? 'failed' : 'done';
  const investigates = isDatabaseInvestigationTool(tool);
  // Writes ran without a card only when always allowed; their input reads like the card's.
  const summarized =
    info.operation?.risk === OperationRisk.Write || info.operation?.risk === OperationRisk.Critical
      ? info.operation
      : undefined;
  const head = (
    <>
      <span className={styles.actionIcon} aria-hidden="true">
        {state === 'running' ? <span className={styles.actionPulse} /> : <Icon name={STATE_ICON[state]} size="sm" />}
      </span>
      <span className={state === 'running' ? `${styles.actionTitle} shimmer` : styles.actionTitle}>{info.title}</span>
      {info.subject !== undefined && (
        <span className={styles.actionSubject}>
          {typeof path === 'string' ? <FileLink name={path}>{info.subject}</FileLink> : info.subject}
        </span>
      )}
      {state === 'failed' && <span className={styles.actionNote}>{C.toolFailed}</span>}
      {state === 'stopped' && <span className={styles.actionNote}>{C.toolStopped}</span>}
    </>
  );
  return (
    <details className={styles.action} data-state={state} data-tool data-testid="assistant-action">
      <summary className={styles.actionHead}>
        {head}
        <span className={styles.actionChevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </summary>
      <div className={styles.actionBody}>
        {summarized !== undefined && <InputSummary operation={summarized} input={input} />}
        {investigates && (
          <DatabaseInvestigationPayload
            owner={conversationId === undefined ? undefined : { kind: 'assistant', id: conversationId }}
            input={input}
            startedAt={call.ts}
            active={state === 'running'}
            output={result?.data.status === 'completed' ? result.data.output : undefined}
            error={result?.data.status === 'error' ? result.data.error : undefined}
          />
        )}
        {!investigates && (
          <>
            <p className={styles.actionMeta}>
              {C.toolName} <span className="mono">{tool}</span>
            </p>
            <pre className={styles.json}>{rawInput(input)}</pre>
            {result !== undefined && (
              <pre className={styles.json}>
                {result.data.status === 'error' ? result.data.error : result.data.output}
              </pre>
            )}
          </>
        )}
      </div>
    </details>
  );
}
