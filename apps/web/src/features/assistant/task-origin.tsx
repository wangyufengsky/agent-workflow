import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { locateMessage } from './reading-position.ts';
import { transfersQuery } from './task-transfer.queries.ts';
export function TaskOrigin({ taskId }: { taskId: string }) {
  const links = useQuery(transfersQuery);
  if (links.isError) return <ErrorState error={links.error} />;
  const origin = links.data?.find((t) => t.taskId === taskId);
  if (!origin) return null;
  return origin.available ? (
    <Link
      to={ROUTES.home}
      search={{ conversation: origin.conversationId }}
      onClick={() => locateMessage(origin.conversationId, String(origin.seq))}
    >
      {C.source}
    </Link>
  ) : (
    <span className="hint">{C.deleted}</span>
  );
}
