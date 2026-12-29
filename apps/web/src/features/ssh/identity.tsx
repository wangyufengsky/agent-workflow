import type { SshServerDTO } from '@aw/shared';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import s from './servers.module.css';
export function ServerIdentity({ server }: { server: SshServerDTO }) {
  return (
    <div className={s.identity}>
      <div className={s.line}>
        {server.environment && <span className={s.badge}>{server.environment}</span>}
        <strong>{server.name}</strong>
        <span className={s.status} data-connected={!!server.connectionId}>
          {C.access(server)}
        </span>
      </div>
      <span className="mono">{C.account(server)}</span>
    </div>
  );
}
