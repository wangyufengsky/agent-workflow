import {
  type AssistantConfirmationDTO,
  assistantToolName,
  MCP_ASSISTANT_TOOL_PREFIX,
  needsConfirmationOutputSchema,
  type SshReceipt,
  SshState,
  sshActive,
  sshExecOp,
  sshExecResultSchema,
  sshTargetSchema,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Icon } from '../../components/icon.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';

import { showServer } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { selectionQuery } from './servers.queries.ts';

type ToolResult = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>;
function Inspect({ id, serverId, name }: { id: string; serverId: string; name: string }) {
  const navigate = useNavigate();
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={(e) => {
        e.preventDefault();
        showServer(id, serverId, name);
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
  return (
    <>
      <Target target={target} command={input.command} />
      {confirmation.status === 'pending' && data && target.connectionId !== server?.connectionId && (
        <p role="status">{C.stale}</p>
      )}
      {server && <Inspect id={id} serverId={server.id} name={target.name} />}
    </>
  );
}

type CommandCall = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;
type Step = {
  call: CommandCall;
  result: ToolResult | undefined;
  receipt: ReturnType<typeof sshExecResultSchema.parse> | undefined;
};
const operation = MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(sshExecOp.id);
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
    if (
      entry.kind !== TranscriptEntryKind.ToolCall ||
      entry.data.tool !== operation ||
      typeof entry.data.input.serverId !== 'string'
    ) {
      last = undefined;
      continue;
    }
    const result = results.get(entry.data.callId);
    const output = readResult(result);
    if (needsConfirmationOutputSchema.safeParse(output).success) {
      last = undefined;
      continue;
    }
    const step = { call: entry, result, receipt: sshExecResultSchema.safeParse(output).data };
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
  const active = data?.activities.find((a) => a.serverId === serverId && sshActive(a.state));
  const r = latest.receipt;
  const state = r?.state ?? (latest.result ? SshState.Failed : busy ? active?.state : SshState.Stopped);
  return (
    <details className={s.step} data-state={state} data-testid="ssh-step">
      <summary>
        <Icon name="server" size="sm" />
        <strong>
          {r?.server.name ?? server?.name ?? C.title} · {C.command}
          {steps.length > 1 && C.steps(steps.length)}
        </strong>
        <small className={s.result}>{r ? C.receipt(r) : state ? C.state[state] : C.sending}</small>
        {server && <Inspect id={id} serverId={server.id} name={server.name} />}
      </summary>
      {steps.map(({ call, result, receipt }) => {
        const { command, cwd } = call.data.input;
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
            {receipt?.truncated && <small>{C.recent}</small>}
            <pre className={s.output}>
              {receipt
                ? [receipt.stdout, receipt.stderr].filter(Boolean).join('\n')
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
