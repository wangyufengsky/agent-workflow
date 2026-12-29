export const SshAuthKind = { Password: 'password', PrivateKey: 'private_key', Agent: 'agent' } as const;
export type SshAuthKind = (typeof SshAuthKind)[keyof typeof SshAuthKind];

export const SshDisconnect = { User: 'user', Lost: 'lost', Changed: 'changed' } as const;
export type SshDisconnect = (typeof SshDisconnect)[keyof typeof SshDisconnect];
