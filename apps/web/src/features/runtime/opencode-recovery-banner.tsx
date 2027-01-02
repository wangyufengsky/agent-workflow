import { OpencodeMode, RuntimeStatus, setOpencodeConnectionOp } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { CONNECTION_COPY as C } from '../../copy/runtime.ts';
import { opencodeConnectionQuery, runtimeQuery } from './runtime.queries.ts';

/** Offers a 1-click switch to an isolated managed OpenCode instance when reusing an external server fails. */
export function OpencodeRecoveryBanner() {
  const runtime = useQuery(runtimeQuery).data;
  const client = useQueryClient();
  const recover = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const current = await client.fetchQuery(opencodeConnectionQuery);
      return callOperation(setOpencodeConnectionOp, {
        mode: OpencodeMode.Managed,
        port: current.port,
        username: current.username,
        autoLaunch: current.autoLaunch,
      });
    },
    onSuccess: async (settings) => {
      client.setQueryData(queryKeys.opencodeConnection, settings);
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.runtime }),
        client.invalidateQueries({ queryKey: queryKeys.environment }),
      ]);
    },
  });
  const issue = runtime?.status === RuntimeStatus.Crashed && runtime.external ? runtime.issue : undefined;
  if (!issue) return null;

  return (
    <div className="banner warn col" role="alert">
      <div className="row wrap">
        <div className="col grow">
          <span>{C.issues[issue]}</span>
          <span className="hint">{C.managedFallbackHint}</span>
        </div>
        <div className="row">
          <Button size="sm" pending={recover.isPending} onClick={() => recover.mutate()}>
            {C.switchToManaged}
          </Button>
          <Link to={ROUTES.runtime} className="btn ghost sm">
            {C.connectionSettings}
          </Link>
        </div>
      </div>
      {recover.isError && <ErrorState error={recover.error} />}
    </div>
  );
}
