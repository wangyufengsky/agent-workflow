import { isProductionSshEnvironment, type SshServerDTO } from '@aw/shared';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import s from './servers.module.css';
export function ServerIdentity({ server }: { server: SshServerDTO }) {
  return (
    <div className={s.identity}>
      <div className={s.line}>
        {server.environment && (
          <span className={s.badge} data-prod={isProductionSshEnvironment(server.environment) || undefined}>
            {server.environment}
          </span>
        )}
        <strong>{server.name}</strong>
        <ServerStatus server={server} />
      </div>
      <span className="mono">{C.account(server)}</span>
    </div>
  );
}

export function ServerStatus({ server, environment = false }: { server: SshServerDTO; environment?: boolean }) {
  return (
    <span className={s.serverStatus} title={C.location(server)}>
      {environment && server.environment && (
        <span className={s.badge} data-prod={isProductionSshEnvironment(server.environment) || undefined}>
          {server.environment}
        </span>
      )}
      <span className={s.status} data-connected={!!server.connectionId}>
        {C.access(server)}
      </span>
    </span>
  );
}
