import { z } from 'zod';
import { DIFF_FILE_MAX_BYTES } from '../../constants/limits.ts';
import { SshActivityKind, SshAuthKind, SshDisconnect, SshState, SshWriteMode, SshWriter } from '../../enums/ssh.ts';
import { assistantTerminalSchema, terminalUpdateSchema } from './assistant-terminals.ts';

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
    jumpServerId: z.string().min(1).nullable().optional(),
  })
  .refine((v) => v.authKind !== SshAuthKind.PrivateKey || v.keyPath.trim().length > 0, { path: ['keyPath'] });
export type SshConfig = z.infer<typeof sshConfigSchema>;

export const sshServerSchema = sshConfigSchema.safeExtend({
  id: z.string(),
  jumpServerId: z.string().min(1).nullable(),
  hasCredential: z.boolean(),
  hostKey: sshHostKeySchema.nullable(),
  connectionId: z.string().nullable(),
  sftp: z.boolean().nullable(),
  safeReplace: z.boolean().nullable(),
  disconnectReason: z.enum(SshDisconnect).nullable(),
  conversations: z.number().int(),
  transfers: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SshServerDTO = z.infer<typeof sshServerSchema>;

export const sshAuthSchema = z.object({ secret: z.string().optional(), trustedHost: sshHostKeySchema.optional() });

export const sshConfigCandidateSchema = z.object({
  alias: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1),
  authKind: z.enum(SshAuthKind),
  keyPath: z.string(),
  proxyJump: z.string().nullable(),
  alreadySaved: z.boolean(),
  unsupportedReason: z.enum(['proxy_command', 'multi_jump_raw', 'unresolved_proxy_jump', 'match_directive']).nullable(),
});
export type SshConfigCandidate = z.infer<typeof sshConfigCandidateSchema>;

export const sshConfigDiscoverySchema = z.object({
  configPath: z.string(),
  exists: z.boolean(),
  items: z.array(sshConfigCandidateSchema),
});
export type SshConfigDiscovery = z.infer<typeof sshConfigDiscoverySchema>;

export const importSshConfigSchema = z.object({
  aliases: z.array(z.string().min(1)).min(1),
  environment: z.string().trim().default(''),
  projectIds: z.array(z.string().min(1)).default([]),
});
export type ImportSshConfig = z.infer<typeof importSshConfigSchema>;
export const saveSshServerSchema = z.object({
  id: z.string().optional(),
  config: sshConfigSchema,
  secret: z.string().min(1).optional(),
  forgetSaved: z.boolean().optional(),
});
export const testSshServerSchema = sshAuthSchema.extend({ id: z.string().optional(), config: sshConfigSchema });
export const connectSshServerSchema = sshAuthSchema.extend({
  id: z.string(),
  remember: z.boolean().optional(),
  expectedUpdatedAt: z.number().optional(),
});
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
  manual: z.boolean().optional(),
  kind: z.enum(SshActivityKind),
  state: z.enum(SshState),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  exitSignal: z.string().nullable(),
});
export type SshActivity = z.infer<typeof sshActivitySchema>;
export const sshSharedSchema = sshTerminalSchema.extend({
  writer: z.enum(SshWriter),
  revision: z.int().nonnegative(),
  truncated: z.boolean(),
});
export type SshShared = z.infer<typeof sshSharedSchema>;
export const sshSharedRefSchema = sshRefSchema.extend({ terminalId: z.string().min(1) });
export const sshControlSchema = sshSharedRefSchema.extend({
  revision: z.int().nonnegative(),
  action: z.enum(['take', 'return', 'close']),
});
export type SshControl = z.infer<typeof sshControlSchema>;
export const sshSharedWriteSchema = sshSharedRefSchema.extend({
  revision: z.int().nonnegative(),
  data: z.string().min(1),
});
export type SshSharedWrite = z.infer<typeof sshSharedWriteSchema>;
export const sshSharedUpdateSchema = sshSharedRefSchema.extend(
  terminalUpdateSchema.pick({ size: true, title: true }).shape,
);
export type SshSharedUpdate = z.infer<typeof sshSharedUpdateSchema>;
export const sshSelectionSchema = z.object({
  currentServerId: z.string().nullable(),
  items: z.array(sshServerSchema),
  activities: z.array(sshActivitySchema),
  terminals: z.array(sshSharedSchema),
});
export type SshSelection = z.infer<typeof sshSelectionSchema>;
const sshIdentity = z
  .object(sshServerSchema.shape)
  .pick({ name: true, environment: true, host: true, port: true, username: true });
export const sshAvailableServerSchema = sshIdentity.extend({ serverId: z.string(), connected: z.boolean() });
export const sshUseTargetSchema = sshIdentity.extend({ updatedAt: z.number() });
export const sshUseServerSchema = z.object({
  serverId: z.string().min(1).describe('Exact saved serverId from ssh_list_servers.'),
  profile: sshUseTargetSchema.optional(),
  promptForLogin: z.literal(true).optional(),
});
export type SshUseServer = z.infer<typeof sshUseServerSchema>;
export const sshModelServerSchema = sshAvailableServerSchema.extend({
  shared: z.object({ terminalId: z.string(), writer: z.enum(SshWriter), running: z.boolean() }).optional(),
  sftp: z.boolean().nullable(),
  initialDirectory: z.string(),
  notes: z.string(),
});
export type SshModelServer = z.infer<typeof sshModelServerSchema>;
/** 服务端准备确认时固定目标。模型输入不含账户、选择身份或连接标识。 */
export const sshTargetSchema = sshIdentity.extend({
  connectionId: z.string(),
  selectionId: z.string(),
  revision: z.int().nonnegative().optional(),
  terminalTitle: z.string().optional(),
  directory: sshDirectorySchema,
  safeReplace: z.boolean().optional(),
  source: z.object({ name: z.string(), localFile: z.boolean() }).optional(),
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

const remotePath = z
  .string()
  .min(1)
  .refine((s) => !s.includes('\0'))
  .describe('Linux path, absolute or relative to the selected initial directory.');
const cursor = z.int().nonnegative().optional().describe('Pass back the next cursor unchanged.');
export const sshRemoteSchema = sshExecSchema.pick({ serverId: true, target: true });
export const sshPtySchema = sshRemoteSchema.extend({
  terminalId: z.string().min(1).describe('Use the terminalId returned by ssh_terminal_open in this conversation.'),
});
export const sshPtyReadSchema = sshPtySchema.extend({
  cursor: z
    .int()
    .nonnegative()
    .optional()
    .describe('Use next from the last terminal read. Omit to see the latest output.'),
  waitMs: z
    .int()
    .min(0)
    .max(15000)
    .optional()
    .describe('If no new output is available, wait up to this many milliseconds for the next block.'),
});
export const sshPtyWriteSchema = sshPtySchema.extend({
  data: z
    .string()
    .min(1)
    .describe(
      'Exact input block for the shared PTY, including a newline to submit a command. Never enter a password or key.',
    ),
});
export const sshPtyResultSchema = sshReceiptSchema.extend({
  terminalId: z.string(),
  writer: z.enum(SshWriter),
  running: z.boolean(),
  output: z.string().optional(),
  next: z.int().nonnegative().optional(),
  more: z.boolean().optional(),
  truncated: z.boolean().optional(),
});
export type SshPtyResult = z.infer<typeof sshPtyResultSchema>;
export type SshPtyRead = z.infer<typeof sshPtyReadSchema>;
export type SshPtyWrite = z.infer<typeof sshPtyWriteSchema>;
export const sshListFilesSchema = sshRemoteSchema.extend({ path: remotePath.default('.'), cursor });
export const sshReadFileSchema = sshRemoteSchema.extend({
  path: remotePath,
  cursor,
  forEdit: z
    .boolean()
    .optional()
    .describe('For multi-page text, request a version for editing. The returned page remains bounded.'),
});
const editing = {
  path: remotePath,
  version: z.string().min(1).describe('Copy page.version from ssh_read_file for this server and path.'),
};
const content = z
  .string()
  .max(DIFF_FILE_MAX_BYTES)
  .refine((s) => !s.includes('\0') && s.isWellFormed());
export const sshEditFileSchema = sshRemoteSchema.extend({
  ...editing,
  oldText: content.describe(
    'Exact unique text from the returned page. Include context to disambiguate. Empty only for an empty file.',
  ),
  newText: content.describe('Replace that one occurrence with this text. Keep surrounding text and line endings.'),
});
export type SshEditFile = z.infer<typeof sshEditFileSchema>;
export const sshUploadSchema = sshRemoteSchema
  .extend({
    path: remotePath.describe('Remote destination including the filename, or destination folder for a directory.'),
    attachment_id: z
      .string()
      .min(1)
      .optional()
      .describe('ID of the original attachment sent in this chat. Omit workspace.'),
    workspace: z
      .object({ workspaceId: z.string().min(1), path: z.string().min(1) })
      .optional()
      .describe('Alternative source inside the active workspace. Use a workspace-relative path.'),
  })
  .refine((input) => !!input.attachment_id !== !!input.workspace, {
    message: 'Specify either attachment_id or workspace.',
  });
export type SshUpload = z.infer<typeof sshUploadSchema>;
const filename = z
  .string()
  .min(1)
  .refine((s) => s !== '.' && s !== '..' && !/[\\/\0]/.test(s));
export const sshDownloadSchema = sshRemoteSchema.extend({
  path: remotePath,
  name: filename.optional().describe('Optional basename. Existing files are kept and duplicates get a number.'),
  workspaceId: z
    .string()
    .min(1)
    .optional()
    .describe('Omit for a new conversation file. Only for a requested write to the active development workspace.'),
});
export type SshDownload = z.infer<typeof sshDownloadSchema>;
const remoteInfo = z.object({ size: z.number().nonnegative(), modifiedAt: z.number() });
export const sshEntrySchema = remoteInfo.extend({ name: z.string(), directory: z.boolean(), link: z.boolean() });
export type SshEntry = z.infer<typeof sshEntrySchema>;
const page = remoteInfo.extend({ path: z.string(), next: z.int().nonnegative().nullable() });
export const sshFilePageSchema = z.discriminatedUnion('kind', [
  page.extend({ kind: z.literal('directory'), items: z.array(sshEntrySchema) }),
  page.extend({ kind: z.literal('text'), text: z.string(), version: z.string().optional() }),
  page.extend({ kind: z.literal('binary') }),
]);
export type SshFilePage = z.infer<typeof sshFilePageSchema>;
export const sshFileProgressSchema = z.object({
  path: z.string(),
  local: z.string().optional(),
  attachment_id: z.string().optional(),
  current: z.string().optional(),
  bytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative().optional(),
  mode: z.enum(SshWriteMode).optional(),
  completed: z.number().int().nonnegative(),
  skipped: z.array(z.string()).optional(),
  cleanupPath: z.string().optional(),
  incomplete: z.boolean().optional(),
  conflict: z.boolean().optional(),
});
export type SshFileProgress = z.infer<typeof sshFileProgressSchema>;
const files = { file: sshFileProgressSchema, page: sshFilePageSchema.optional(), error: z.string().optional() };
export const sshFileResultSchema = sshReceiptSchema.extend(files);
export type SshFileResult = z.infer<typeof sshFileResultSchema>;
export const sshResultSchema = z.union([sshExecResultSchema, sshFileResultSchema, sshPtyResultSchema]);
export type SshResult = z.infer<typeof sshResultSchema>;
const personal = z.object({ id: z.string().min(1), connectionId: z.string().min(1), path: remotePath });
const caller = { conversationId: z.string().min(1).optional() };
export const sshBrowseSchema = personal.extend({
  ...caller,
  cursor,
  directory: z.boolean(),
  fullText: z.boolean().optional(),
});
export type SshBrowse = z.infer<typeof sshBrowseSchema>;
export const sshSaveTextSchema = personal.extend({ ...caller, ...editing, text: content });
export type SshSaveText = z.infer<typeof sshSaveTextSchema>;
export const sshPersonalTransferSchema = personal.extend({
  conversationId: z.string().min(1).optional(),
  kind: z.enum([SshActivityKind.Upload, SshActivityKind.Download]),
  localPath: z.string().min(1),
});
export type SshPersonalTransfer = z.infer<typeof sshPersonalTransferSchema>;
export const SSH_RECENT_CHARS = 128 * 1024;
export const sshRecordSchema = sshActivitySchema.extend({
  edit: z.object({ oldText: z.string(), newText: z.string(), latest: z.boolean().optional() }).optional(),
  ...files,
  file: sshFileProgressSchema.optional(),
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
