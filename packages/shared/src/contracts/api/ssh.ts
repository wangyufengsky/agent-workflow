import { z } from 'zod';
import { SshAuthKind, SshDisconnect } from '../../enums/ssh.ts';
import { assistantTerminalSchema } from './assistant-terminals.ts';

export const sshHostKeySchema = z.object({ algorithm: z.string().min(1), fingerprint: z.string().min(1) });
export type SshHostKey = z.infer<typeof sshHostKeySchema>;
export const sshDirectorySchema = z.string().refine((path) => !path.includes('\0'));
export const sshConfigSchema = z
  .object({
    name: z.string().trim().min(1),
    environment: z.string().trim(),
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
    username: z.string().trim().min(1),
    authKind: z.enum(SshAuthKind),
    keyPath: z.string(),
    initialDirectory: sshDirectorySchema,
    projectIds: z.array(z.string().min(1)),
    notes: z.string().trim(),
  })
  .refine((v) => v.authKind !== SshAuthKind.PrivateKey || v.keyPath.trim().length > 0, { path: ['keyPath'] });
export type SshConfig = z.infer<typeof sshConfigSchema>;

export const sshServerSchema = sshConfigSchema.safeExtend({
  id: z.string(),
  hasCredential: z.boolean(),
  hostKey: sshHostKeySchema.nullable(),
  connectionId: z.string().nullable(),
  sftp: z.boolean().nullable(),
  disconnectReason: z.enum(SshDisconnect).nullable(),
  conversations: z.number().int(),
  transfers: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SshServerDTO = z.infer<typeof sshServerSchema>;

export const sshAuthSchema = z.object({ secret: z.string().optional(), trustedHost: sshHostKeySchema.optional() });
export const saveSshServerSchema = z.object({
  id: z.string().optional(),
  config: sshConfigSchema,
  secret: z.string().min(1).optional(),
  forgetSaved: z.boolean().optional(),
});
export const testSshServerSchema = sshAuthSchema.extend({ id: z.string().optional(), config: sshConfigSchema });
export const connectSshServerSchema = sshAuthSchema.extend({ id: z.string(), remember: z.boolean().optional() });
export const sshCapabilitiesSchema = z.object({ shell: z.boolean(), sftp: z.boolean(), hostKey: sshHostKeySchema });
export type SshCapabilities = z.infer<typeof sshCapabilitiesSchema>;
export type SaveSshServer = z.infer<typeof saveSshServerSchema>;
export type TestSshServer = z.infer<typeof testSshServerSchema>;
export type ConnectSshServer = z.infer<typeof connectSshServerSchema>;
export const sshTerminalSchema = assistantTerminalSchema
  .omit({ workspaceId: true, conversationId: true })
  .extend({ serverId: z.string() });
export type SshTerminalDTO = z.infer<typeof sshTerminalSchema>;
