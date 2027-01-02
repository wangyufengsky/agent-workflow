export const SshAuthKind = { Password: 'password', PrivateKey: 'private_key', Agent: 'agent' } as const;
export type SshAuthKind = (typeof SshAuthKind)[keyof typeof SshAuthKind];

export const SshDisconnect = { User: 'user', Lost: 'lost', Changed: 'changed' } as const;
export type SshDisconnect = (typeof SshDisconnect)[keyof typeof SshDisconnect];
export const SshActivityKind = {
  Exec: 'exec',
  Open: 'terminal_open',
  ReadTerminal: 'terminal_read',
  Write: 'terminal_write',
  Close: 'terminal_close',
  List: 'list',
  Read: 'read',
  Edit: 'edit',
  Upload: 'upload',
  Download: 'download',
} as const;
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
export const SshWriteMode = { Create: 'create', Replace: 'replace', Overwrite: 'overwrite' } as const;
export type SshWriteMode = (typeof SshWriteMode)[keyof typeof SshWriteMode];
export const sshTransfer = (kind: SshActivityKind) =>
  kind === SshActivityKind.Upload || kind === SshActivityKind.Download;
export function sshInteractive(kind: SshActivityKind) {
  return (
    kind === SshActivityKind.Open ||
    kind === SshActivityKind.ReadTerminal ||
    kind === SshActivityKind.Write ||
    kind === SshActivityKind.Close
  );
}
export const SshWriter = { Assistant: 'assistant', User: 'user' } as const;
export type SshWriter = (typeof SshWriter)[keyof typeof SshWriter];

const NON_PROD_ENV_RE = /非生产|预生产|pre[-_\s]?prod|staging/iu;
const PROD_ENV_RE = /^(?:prod|production|prd|live|online)(?:$|[-_\s0-9])/iu;

/** Identifies production environment labels for visual warning badges only; does not alter permission modes. */
export function isProductionSshEnvironment(environment: string): boolean {
  const trimmed = environment.trim();
  if (!trimmed || NON_PROD_ENV_RE.test(trimmed)) return false;
  return PROD_ENV_RE.test(trimmed) || trimmed.includes('生产') || trimmed === '正式' || trimmed.startsWith('正式环境');
}
