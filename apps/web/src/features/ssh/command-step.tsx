import {
  type AssistantConfirmationDTO,
  assistantToolName,
  SshActivityKind as Kind,
  MCP_ASSISTANT_TOOL_PREFIX,
  needsConfirmationOutputSchema,
  type SshReceipt,
  type SshResult,
  SshState,
  sshActive,
  sshDownloadOp,
  sshEditFileOp,
  sshExecOp,
  sshListFilesOp,
  sshReadFileOp,
  sshReceiptSchema,
  sshResultSchema,
  sshTargetSchema,
  sshTerminalCloseOp,
  sshTerminalOpenOp,
  sshTerminalReadOp,
  sshTerminalWriteOp,
  sshUploadOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Icon } from '../../components/icon.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { serverPanel, showServer } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { RemoteDiff } from './remote-diff.tsx';
import { selectionQuery } from './servers.queries.ts';
import { FileSummary } from './transfer.tsx';

type ToolResult = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>;
function Inspect({
  id,
  serverId,
  name,
  kind,
  operationId,
}: {
  id: string;
  serverId: string;
  name: string;
  kind?: Kind | undefined;
  operationId?: string | undefined;
}) {
  const navigate = useNavigate();
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={(e) => {
        e.preventDefault();
        showServer(id, serverId, name, kind ? serverPanel(kind) : undefined, operationId);
        if (window.location.pathname !== ROUTES.home) void navigate({ to: ROUTES.home, search: { conversation: id } });
      }}
    >
      {C.view}
    </Button>
  );
}

function Target({ target, command }: { target: SshReceipt['server']; command: unknown }) {
  return (
    <div className={s.proposal}>
      <strong>{[target.environment, target.name].filter(Boolean).join(' · ')}</strong>
      <div className="mono">
        {C.account(target)} · {target.directory || C.initial}
      </div>
      {typeof command === 'string' && <pre className={s.input}>{command}</pre>}
    </div>
  );
}

export function CommandProposal({ confirmation }: { confirmation: AssistantConfirmationDTO }) {
  const { conversationId: id, input } = confirmation;
  const { data } = useQuery(selectionQuery(id));
  const server = data?.items.find((item) => item.id === input.serverId);
  const target = sshTargetSchema.parse(input.target);
  const terminal = data?.terminals.find((t) => t.id === input.terminalId);
  const kind = operations.get(MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(confirmation.operationId));
  const receipt = confirmation.result?.ok ? sshReceiptSchema.safeParse(confirmation.result.output).data : undefined;
  return (
    <>
      <Target target={target} command={input.command} />
      {target.terminalTitle && (
        <div className={s.summary}>
          <strong>
            {C.panels.shared} · {target.terminalTitle}
          </strong>
          <span className="mono">{String(input.terminalId)}</span>
          {confirmation.status === 'pending' && typeof input.data === 'string' && (
            <>
              <small>{C.terminalInput}</small>
              <pre className={s.output}>{JSON.stringify(input.data)}</pre>
            </>
          )}
          {confirmation.status === 'pending' && data && target.revision !== terminal?.revision && (
            <span role="status">{C.terminalStale}</span>
          )}
        </div>
      )}
      {typeof input.path === 'string' && (
        <div className={s.summary}>
          {kind === Kind.Edit && typeof input.oldText === 'string' && typeof input.newText === 'string' ? (
            <>
              <span className="mono">{input.path}</span>
              <strong>{target.safeReplace === false ? C.direct : C.verifyBefore}</strong>
              <RemoteDiff
                path={input.path}
                before={input.oldText}
                after={input.newText}
                from={C.original}
                to={
                  confirmation.status === 'pending'
                    ? C.proposed
                    : receipt?.state === SshState.Completed
                      ? C.diffChange
                      : C.proposal
                }
              />
            </>
          ) : target.source ? (
            <>
              <span>{target.source.localFile ? C.sourceNow : input.workspace ? C.fromWorkspace : C.sourceSaved}</span>
              <span className="mono">
                {target.source.name} → {input.path}
              </span>
              <strong>{target.safeReplace === false ? C.direct : C.replace}</strong>
            </>
          ) : (
            <span className="mono">
              {input.path} → {input.workspaceId ? C.toWorkspace : C.toChat}
            </span>
          )}
        </div>
      )}
      {confirmation.status === 'pending' && data && target.connectionId !== server?.connectionId && (
        <p role="status">{C.stale}</p>
      )}
      {server && (
        <Inspect id={id} serverId={server.id} name={target.name} kind={kind} operationId={receipt?.operationId} />
      )}
    </>
  );
}

type CommandCall = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;
type Step = {
  call: CommandCall;
  result: ToolResult | undefined;
  kind: Kind;
  receipt: SshResult | undefined;
};
const operations = new Map<string, Kind>([
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshExecOp.id), Kind.Exec],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshTerminalOpenOp.id), Kind.Open],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshTerminalReadOp.id), Kind.ReadTerminal],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshTerminalWriteOp.id), Kind.Write],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshTerminalCloseOp.id), Kind.Close],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshListFilesOp.id), Kind.List],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshReadFileOp.id), Kind.Read],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshEditFileOp.id), Kind.Edit],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshUploadOp.id), Kind.Upload],
  [MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshDownloadOp.id), Kind.Download],
]);
function readResult(result?: ToolResult) {
  if (result?.data.status !== 'completed' || !result.data.output) return;
  try {
    return JSON.parse(result.data.output) as unknown;
  } catch {
    return;
  }
}

/** 连续的同机操作保留一个可展开的现场入口。确认、发言、文件卡和其他工具仍留在原来的位置。 */
export function commandGroups(entries: readonly TranscriptEntry[], results: ReadonlyMap<string, ToolResult>) {
  const groups = new Map<number, Step[]>();
  let last: Step[] | undefined;
  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.ToolResult) continue;
    const kind = entry.kind === TranscriptEntryKind.ToolCall ? operations.get(entry.data.tool) : undefined;
    if (entry.kind !== TranscriptEntryKind.ToolCall || !kind || typeof entry.data.input.serverId !== 'string') {
      last = undefined;
      continue;
    }
    const result = results.get(entry.data.callId);
    const output = readResult(result);
    if (needsConfirmationOutputSchema.safeParse(output).success) {
      last = undefined;
      continue;
    }
    const step = {
      kind,
      call: entry,
      result,
      receipt: sshResultSchema.safeParse(output).data,
    };
    if (last && last[0]?.call.data.input.serverId === entry.data.input.serverId) {
      last.push(step);
      groups.set(entry.seq, []);
    } else {
      last = [step];
      groups.set(entry.seq, last);
    }
  }
  return groups;
}

export function CommandGroup({ id, steps, busy }: { id: string; steps: Step[]; busy: boolean }) {
  const { data } = useQuery(selectionQuery(id));
  const latest = steps.at(-1);
  if (!latest) return null;
  const serverId = latest.call.data.input.serverId;
  const server = data?.items.find((s) => s.id === serverId);
  const active = data?.activities.find(
    (a) => a.serverId === serverId && !a.manual && a.kind === latest.kind && sshActive(a.state),
  );
  const r = latest.receipt;
  const state = r?.state ?? (latest.result ? SshState.Failed : busy ? active?.state : SshState.Stopped);
  return (
    <details className={s.step} data-state={state} data-testid="ssh-step">
      <summary>
        <Icon name="server" size="sm" />
        <strong>
          {[r?.server.environment ?? server?.environment, r?.server.name ?? server?.name ?? C.title]
            .filter(Boolean)
            .join(' · ')}{' '}
          · {C.action[latest.kind]}
          {steps.length > 1 && C.steps(steps.length)}
        </strong>
        <small className={s.result}>{r ? C.receipt(r) : state ? C.state[state] : C.sending}</small>
        {server && (
          <Inspect
            id={id}
            serverId={server.id}
            name={server.name}
            kind={latest.kind}
            operationId={r?.operationId ?? active?.operationId}
          />
        )}
      </summary>
      {steps.map(({ call, result, receipt }) => {
        const { command, cwd, path, oldText, newText } = call.data.input;
        const target =
          receipt?.server ??
          (server && { ...server, directory: typeof cwd === 'string' ? cwd : server.initialDirectory });
        return (
          <section className={s.detail} key={call.data.callId}>
            {target ? (
              <Target target={target} command={command} />
            ) : (
              typeof command === 'string' && <pre className={s.input}>{command}</pre>
            )}
            {receipt && <small>{C.receipt(receipt)}</small>}
            {receipt && 'file' in receipt ? (
              <FileSummary file={receipt.file} kind={receipt.kind} />
            ) : typeof path === 'string' ? (
              <div className="mono">{path}</div>
            ) : null}
            {typeof path === 'string' && typeof oldText === 'string' && typeof newText === 'string' && (
              <RemoteDiff
                path={path}
                before={oldText}
                after={newText}
                from={C.original}
                to={receipt?.state === SshState.Completed ? C.diffChange : C.proposal}
              />
            )}
            {receipt && 'truncated' in receipt && receipt.truncated && <small>{C.recent}</small>}
            <pre className={s.output}>
              {receipt
                ? 'file' in receipt
                  ? (receipt.error ?? (receipt.page?.kind === 'text' ? receipt.page.text : null))
                  : 'terminalId' in receipt
                    ? receipt.output
                    : [receipt.stdout, receipt.stderr].filter(Boolean).join('\n')
                : result?.data.status === 'error'
                  ? result.data.error
                  : result?.data.output}
            </pre>
          </section>
        );
      })}
    </details>
  );
}
