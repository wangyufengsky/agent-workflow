import { OpencodeMode, RuntimeStatus } from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { CONNECTION_COPY as C } from '../../copy/runtime.ts';
import { opencodeConnectionQuery, runtimeQuery, useSaveOpencodeConnection } from './runtime.queries.ts';

/** Offers a 1-click switch to an isolated managed OpenCode instance when reusing an external server fails. */
export function OpencodeRecoveryBanner() {
  const runtime = useQuery(runtimeQuery).data;
  const client = useQueryClient();
  const save = useSaveOpencodeConnection();
  const issue = runtime?.status === RuntimeStatus.Crashed && runtime.external ? runtime.issue : undefined;
  if (!issue) return null;

  async function switchToManaged() {
    const current = await client.fetchQuery(opencodeConnectionQuery);
    save.mutate({
      mode: OpencodeMode.Managed,
      port: current.port,
      username: current.username,
      autoLaunch: current.autoLaunch,
    });
  }

  return (
    <div className="banner warn col" role="alert">
      <div className="row wrap">
        <div className="col grow">
          <span>{C.issues[issue]}</span>
          <span className="hint">{C.managedFallbackHint}</span>
        </div>
        <div className="row">
          <Button size="sm" pending={save.isPending} onClick={() => void switchToManaged()}>
            {C.switchToManaged}
          </Button>
          <Link to={ROUTES.runtime} className="btn ghost sm">
            {C.connectionSettings}
          </Link>
        </div>
      </div>
      {save.isError && <ErrorState error={save.error} />}
    </div>
  );
}
