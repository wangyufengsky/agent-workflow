import {
  EXCEL_TOOL,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  OperationRisk,
  type TranscriptEntry,
  type TranscriptEntryKind,
} from '@aw/shared';
import { Icon, type IconName } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C, CONFIRMATION_COPY as CONFIRM } from '../../copy/assistant.ts';
import { ATTEMPT_COPY } from '../../copy/attempts.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { isDatabaseInvestigationTool } from '../databases/database-investigation-evidence.tsx';
import { DatabaseInvestigationPayload } from '../databases/database-investigation-payload.tsx';
import { ExcelTrial } from '../excel/excel-trial.tsx';
import { lineDelta } from '../stream/stream-items.ts';
import styles from './cards.module.css';
import { FileLink } from './conversation-links.tsx';
import { QuoteButton } from './conversation-references.tsx';
import { ElapsedSeconds, formatToolDuration } from './elapsed-seconds.tsx';
import { InputSummary } from './input-summary.tsx';
import type { MergedPermission } from './permission-history.tsx';
import { BashDetails, EditDiffDetails, GenericDetails, ReadDetails } from './tool-details.tsx';
import { describeTool, type ToolInfo } from './tool-label.ts';

type ToolCall = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;
export type ToolResult = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>;

type RowState = 'running' | 'done' | 'failed' | 'stopped';
const STATE_ICON: Record<Exclude<RowState, 'running'>, IconName> = { done: 'check', failed: 'alert', stopped: 'stop' };

/** 参错仅采用服务端给出的标题。没有已验证参数，不构造业务摘要或操作链接。 */
function rowInfo(
  tool: string,
  input: Record<string, unknown>,
  result: ToolResult | undefined,
  directory?: string,
): ToolInfo {
  if (result?.data.status === 'error' && result.data.validationTool)
    return { title: describeTool(result.data.validationTool, {}).title };
  return describeTool(tool, input, directory);
}

/** 委派详情和子会话仅展示工具用途和真实状态。参数与输出可能包含未公开的资料。 */
export function DelegatedTool({ tool, result, busy }: { tool: string; result: ToolResult | undefined; busy: boolean }) {
  const status = result?.data.status;
  const state = COLLABORATION_COPY.state;
  return (
    <span className="hint">
      {rowInfo(tool, {}, result).title} ·{' '}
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

function editDelta(tool: string, input: Record<string, unknown>): { added: number; removed: number } | undefined {
  if (tool === 'edit') {
    const before = typeof input.oldString === 'string' ? input.oldString : '';
    const after = typeof input.newString === 'string' ? input.newString : '';
    if (before === '' && after === '') return undefined;
    return lineDelta(before, after);
  }
  if (tool === 'write' && typeof input.content === 'string') {
    const count = input.content === '' ? 0 : input.content.replace(/\n$/, '').split('\n').length;
    return { added: count, removed: 0 };
  }
  return undefined;
}

/** 工具默认折叠。展开可核对结构化详情或原始参数与返回值。 */
export function ToolRow({
  call,
  conversationId,
  directory,
  result,
  busy,
  autoPermissions,
}: {
  call: ToolCall;
  conversationId?: string;
  /** Workspace root used to render relative shortened file paths. */
  directory?: string | undefined;
  result: ToolResult | undefined;
  /** The conversation is still working: a call without a result runs rather than was stopped. */
  busy: boolean;
  /** Auto-allowed permissions merged into this tool call so they do not clutter the stream. */
  autoPermissions?: readonly MergedPermission[] | undefined;
}) {
  const { tool, input } = call.data;
  const info = rowInfo(tool, input, result, directory);
  const path = input.filePath ?? input.path;
  const state: RowState =
    result === undefined ? (busy ? 'running' : 'stopped') : result.data.status === 'error' ? 'failed' : 'done';
  const delta = editDelta(tool, input);
  const completedDuration =
    result !== undefined && state !== 'running' ? formatToolDuration(result.ts - call.ts) : null;
  const investigates = isDatabaseInvestigationTool(tool);
  const output = result?.data.status === 'error' ? result.data.error : result?.data.output;
  const raw = rawInput(input);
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
        <span className={styles.actionSubject} title={typeof path === 'string' ? path : info.subject}>
          {typeof path === 'string' ? <FileLink name={path}>{info.subject}</FileLink> : info.subject}
        </span>
      )}
      {delta !== undefined && (
        <span className={styles.actionDelta}>
          <span className={styles.deltaAdd}>+{delta.added}</span>
          {delta.removed > 0 && <span className={styles.deltaDel}>−{delta.removed}</span>}
        </span>
      )}
      {state === 'failed' && <span className={styles.actionNote}>{C.toolFailed}</span>}
      {state === 'stopped' && <span className={styles.actionNote}>{C.toolStopped}</span>}
      {autoPermissions !== undefined && autoPermissions.length > 0 && (
        <span className={styles.actionAuto}>{CONFIRM.autoAllowed}</span>
      )}
      {state === 'running' && (
        <ElapsedSeconds since={call.ts} className={`${styles.actionDuration} ${styles.actionDurationLive}`} />
      )}
      {completedDuration !== null && <span className={styles.actionDuration}>{completedDuration}</span>}
    </>
  );
  return (
    <details className={styles.action} data-state={state} data-tool data-testid="assistant-action">
      <summary className={styles.actionHead}>
        {head}
        <QuoteButton
          citation={{
            kind: 'card',
            text: [
              info.title,
              info.subject,
              state === 'failed'
                ? C.toolFailed
                : state === 'stopped'
                  ? C.toolStopped
                  : state === 'running'
                    ? CONFIRM.running
                    : COLLABORATION_COPY.state.completed,
            ]
              .filter(Boolean)
              .join(' · '),
          }}
        />
        <span className={styles.actionChevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </summary>
      <div className={styles.actionBody}>
        {autoPermissions?.map(({ seq, request, decision }) => (
          <div key={seq} className={styles.actionPerm}>
            <span className={styles.actionMeta}>
              {CONFIRM.automaticDecision(CONFIRM.permissionDecision[decision.reply])}
            </span>
            <pre className={styles.json}>{ATTEMPT_COPY.permission(request.permission, request.patterns.join(' '))}</pre>
            {decision.command !== undefined && !request.patterns.includes(decision.command) && (
              <pre className={styles.json}>{decision.command}</pre>
            )}
            {decision.directory !== undefined && <p className="hint">{decision.directory}</p>}
          </div>
        ))}
        {tool === MCP_ASSISTANT_TOOL_PREFIX + EXCEL_TOOL && state === 'done' && output && (
          <ExcelTrial output={output} />
        )}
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
            {tool === 'bash' && typeof input.command === 'string' ? (
              <BashDetails command={input.command} output={output} failed={state === 'failed'} rawJson={raw} />
            ) : tool === 'edit' ? (
              <EditDiffDetails
                before={typeof input.oldString === 'string' ? input.oldString : ''}
                after={typeof input.newString === 'string' ? input.newString : ''}
                error={state === 'failed' ? output : undefined}
                rawJson={raw}
                filePath={typeof path === 'string' ? path : undefined}
              />
            ) : tool === 'read' ? (
              <ReadDetails output={output} failed={state === 'failed'} rawJson={raw} />
            ) : (
              <GenericDetails output={output} failed={state === 'failed'} rawJson={raw} />
            )}
          </>
        )}
      </div>
    </details>
  );
}
