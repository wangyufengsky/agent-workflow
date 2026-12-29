import { z } from 'zod';
import { SshActivityKind, SshAuthKind, SshDisconnect, SshState } from '../../enums/ssh.ts';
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
export const sshRefSchema = z.object({ conversationId: z.string().min(1), serverId: z.string().min(1) });
export type SshRef = z.infer<typeof sshRefSchema>;
export const sshOperationRefSchema = sshRefSchema.extend({ operationId: z.string().min(1) });
export type SshOperationRef = z.infer<typeof sshOperationRefSchema>;
export const sshActivitySchema = sshOperationRefSchema.extend({
  kind: z.enum(SshActivityKind),
  state: z.enum(SshState),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  exitSignal: z.string().nullable(),
});
export type SshActivity = z.infer<typeof sshActivitySchema>;
export const sshSelectionSchema = z.object({
  items: z.array(sshServerSchema),
  activities: z.array(sshActivitySchema),
});
export type SshSelection = z.infer<typeof sshSelectionSchema>;
const sshIdentity = z
  .object(sshServerSchema.shape)
  .pick({ name: true, environment: true, host: true, port: true, username: true });
export const sshModelServerSchema = sshIdentity.extend({
  serverId: z.string(),
  connected: z.boolean(),
  sftp: z.boolean().nullable(),
  initialDirectory: z.string(),
  notes: z.string(),
});
export type SshModelServer = z.infer<typeof sshModelServerSchema>;
/** 服务端准备确认时固定目标。模型输入不含账户、选择身份或连接标识。 */
export const sshTargetSchema = sshIdentity.extend({
  connectionId: z.string(),
  selectionId: z.string(),
  directory: sshDirectorySchema,
});
export type SshTarget = z.infer<typeof sshTargetSchema>;
export const sshExecSchema = z.object({
  serverId: z.string().min(1).describe('Exact ID of a server selected for this conversation.'),
  command: z
    .string()
    .min(1)
    .refine((s) => !!s.trim() && !s.includes('\0'))
    .describe('Literal remote shell command, may span lines.'),
  cwd: sshDirectorySchema.optional().describe('Remote working directory. Omit for the selected initial directory.'),
  target: sshTargetSchema.optional(),
});
export type SshExec = z.infer<typeof sshExecSchema>;
export const sshReceiptSchema = sshActivitySchema.omit({ conversationId: true }).extend({
  server: sshIdentity.extend({ directory: z.string() }),
});
export type SshReceipt = z.infer<typeof sshReceiptSchema>;
export const sshExecResultSchema = sshReceiptSchema.extend({
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  note: z.string().optional(),
});
export type SshExecResult = z.infer<typeof sshExecResultSchema>;
export const SSH_RECENT_CHARS = 128 * 1024;
export const sshRecordSchema = sshActivitySchema.extend({
  command: z.string(),
  directory: z.string(),
  output: z.string(),
  truncated: z.boolean(),
});
export type SshRecord = z.infer<typeof sshRecordSchema>;
export const sshFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('record'), record: sshRecordSchema }),
  z.object({ type: z.literal('output'), operationId: z.string(), text: z.string() }),
]);
export type SshFrame = z.infer<typeof sshFrameSchema>;
