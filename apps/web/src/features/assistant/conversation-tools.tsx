import { type AssistantConversationDTO, listExternalMcpOp } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_SETTINGS_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import s from './development.module.css';
import { HostTools } from './host-tools.tsx';
import panel from './workspace.module.css';
import { useTabScroll } from './workspace-state.ts';

export function ConversationToolsPane({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const scroll = useTabScroll(c.id);
  const state = useQuery({
    queryKey: ['workspace', c.id, 'tools', c.modelPreference?.model],
    queryFn: () => callOperation(listExternalMcpOp, { id: c.id }),
  });
  if (state.isError) return <ErrorState error={state.error} onRetry={() => void state.refetch()} />;
  if (state.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const { failed, items, hostTools } = state.data;
  return (
    <div ref={scroll} className={panel.scroll}>
      <div className={[s.content, s.integrations].join(' ')}>
        <span className="hint">{C.hostScope}</span>
        {!!failed?.length && (
          <ErrorState
            error={failed.join(', ')}
            message={failed.map((key) => C.hostFailure[key]).join(' · ')}
            onRetry={() => void state.refetch()}
          />
        )}
        <h3>{C.mcp}</h3>
        {!failed?.includes('mcp') && !items.length && <span className="hint">{C.noMcp}</span>}
        {items.map((server) => (
          <section key={server.name} className={s.block}>
            <div className={s.row}>
              <strong>{server.name}</strong>
              {server.source && C[server.source]}
            </div>
            {ASSISTANT_SETTINGS_COPY.externalMcpStatus[server.status]} {server.error}
          </section>
        ))}
        <HostTools unavailable={failed?.includes('tools')} tools={hostTools ?? []} />
      </div>
    </div>
  );
}
