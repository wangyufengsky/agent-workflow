import type { HostToolDTO } from '@aw/shared';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import s from './development.module.css';

export function HostReason({ item }: { item: Pick<HostToolDTO, 'conflict' | 'reason'> }) {
  if (!item.reason) return null;
  return <span>{item.conflict ? C.nameConflict(item.conflict) : C.unavailableReason[item.reason]}</span>;
}

export function HostTools({
  tools,
  change,
  pending,
  failed,
  unavailable,
  error,
}: {
  tools: HostToolDTO[];
  change?: (name: string, enabled: boolean) => void;
  pending?: boolean;
  failed?: string | undefined;
  unavailable?: boolean | undefined;
  error?: unknown;
}) {
  return (
    <>
      <h3>{C.hostTools}</h3>
      {!unavailable && !tools.length && <span className="hint">{C.noHostTools}</span>}
      {tools.length > 0 && change && <span className="hint">{C.directHostTool}</span>}
      {tools.map((tool) => (
        <section
          key={tool.name}
          aria-label={tool.name}
          className={s.block}
          data-selected={(tool.selected && tool.available) || undefined}
        >
          <div className={s.row}>
            <strong>{tool.name}</strong>
            {change && <span>{tool.selected ? C.selected : C.inactive}</span>}
            {tool.available ? <span>{C.usable}</span> : <HostReason item={tool} />}
          </div>
          {tool.description && <span>{tool.description}</span>}
          {tool.parameters && (
            <span className="hint">
              {tool.parameters.length ? C.params + ' · ' + tool.parameters.join('、') : C.noParams}
            </span>
          )}
          {failed === tool.name && !!error && <ErrorState error={error} />}
          {change && (tool.available || tool.selected) && (
            <div className={s.row}>
              <Button size="sm" disabled={pending} onClick={() => change(tool.name, !tool.selected)}>
                {tool.selected ? C.disable : C.enable}
              </Button>
            </div>
          )}
        </section>
      ))}
    </>
  );
}
