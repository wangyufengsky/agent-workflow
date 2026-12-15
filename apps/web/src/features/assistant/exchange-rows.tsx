import type { SessionRequestSummary } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Icon } from '../../components/icon.tsx';
import { formatDateTime } from '../../copy/common.ts';
import { EXCHANGE_COPY as C, requestState } from '../../copy/continuity.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { openWorkspaceTab } from './workspace-state.ts';

export function ExchangeRows({
  id,
  rows,
  compact = false,
}: {
  id: string;
  rows: SessionRequestSummary[];
  compact?: boolean;
}) {
  const chats = useQuery(conversationsQuery);
  if (!rows.length) return null;
  return (
    <div className={compact ? s.source : s.lines}>
      {rows.map((row) => {
        const owner = id === row.ownerId;
        const title =
          chats.data?.find((chat) => chat.id === (owner ? row.targetId : row.ownerId))?.title ||
          (owner ? row.targetTitle : row.ownerTitle) ||
          C.untitled;
        const caption = (owner ? C.targetText(title) : C.sender(title)) + ' · ' + row.projectName;
        return (
          <div key={row.id}>
            <button
              type="button"
              className={s.line}
              onClick={() => openWorkspaceTab(id, { kind: 'exchange', id: row.id })}
              title={row.goal}
            >
              <Icon name={row.budgetHeld || row.problem ? 'alert' : 'message'} />
              <span className={s.copy}>
                <strong>{row.goal}</strong>
                <span>
                  {caption} · {formatDateTime(row.createdAt)}
                </span>
              </span>
              <span className={s.mark} data-alert={!!row.uncertainConversationId || row.budgetHeld || !!row.problem}>
                {requestState(row)}
              </span>
              <Icon name="chevRight" size="sm" />
            </button>
            {compact && (
              <details>
                <summary>{C.more}</summary>
                <p className={s.text}>{row.goal}</p>
                <p className={s.quiet}>{C.origin(row.projectName, row.branch, row.commit)}</p>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
