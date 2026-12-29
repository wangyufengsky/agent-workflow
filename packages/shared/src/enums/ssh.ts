export const SshAuthKind = { Password: 'password', PrivateKey: 'private_key', Agent: 'agent' } as const;
export type SshAuthKind = (typeof SshAuthKind)[keyof typeof SshAuthKind];

export const SshDisconnect = { User: 'user', Lost: 'lost', Changed: 'changed' } as const;
export type SshDisconnect = (typeof SshDisconnect)[keyof typeof SshDisconnect];
export const SshActivityKind = { Exec: 'exec' } as const;
export type SshActivityKind = (typeof SshActivityKind)[keyof typeof SshActivityKind];
export const SshState = {
  Running: 'running',
  Stopping: 'stopping',
  Completed: 'completed',
  Failed: 'failed',
  Stopped: 'stopped',
  Unknown: 'unknown',
} as const;
export type SshState = (typeof SshState)[keyof typeof SshState];
export const sshActive = (state: SshState) => state === SshState.Running || state === SshState.Stopping;
