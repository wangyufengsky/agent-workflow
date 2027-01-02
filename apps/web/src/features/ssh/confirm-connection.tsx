import { ErrorCode, isProductionSshEnvironment, type SshUseServer } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { useServerLogin } from './connection-dialog.tsx';
import { serversQuery } from './servers.queries.ts';

/** 先在用户界面完成必要的身份确认，审批回执只带服务器引用。 */
export function ConfirmConnection({
  serverId,
  profile,
  promptForLogin,
  approve,
  busy,
}: SshUseServer & { approve: () => void; busy: boolean }) {
  const servers = useQuery(serversQuery);
  const login = useServerLogin(approve, undefined, C.useServer);
  const server = servers.data?.items.find((s) => s.id === serverId);
  if (servers.error) return <ErrorState error={servers.error} onRetry={() => void servers.refetch()} />;
  if (servers.isPending) return <span className="spin" />;
  if (
    !server ||
    !profile ||
    server.updatedAt !== profile.updatedAt ||
    server.host !== profile.host ||
    server.username !== profile.username ||
    server.port !== profile.port
  )
    return <span role="status">{ERROR_COPY[ErrorCode.SshTargetChanged]}</span>;
  return (
    <>
      {isProductionSshEnvironment(server.environment) && (
        <span className="banner warn" role="note">
          {C.prodWarning}
        </span>
      )}
      <Button
        size="sm"
        variant="primary"
        disabled={busy || login.pending}
        pending={login.pending}
        onClick={() => void login.connect(server, promptForLogin)}
      >
        {C.useServer}
      </Button>
      {login.dialog}
    </>
  );
}
