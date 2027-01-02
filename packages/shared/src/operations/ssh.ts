import { z } from 'zod';
import { DIFF_FILE_MAX_BYTES } from '../constants/limits.ts';
import { terminalRefSchema, terminalUpdateSchema } from '../contracts/api/assistant-terminals.ts';
import {
  connectSshServerSchema,
  importSshConfigSchema,
  saveSshServerSchema,
  sshAvailableServerSchema,
  sshBrowseSchema,
  sshCapabilitiesSchema,
  sshConfigDiscoverySchema,
  sshControlSchema,
  sshDownloadSchema,
  sshEditFileSchema,
  sshExecResultSchema,
  sshExecSchema,
  sshFilePageSchema,
  sshFileResultSchema,
  sshListFilesSchema,
  sshModelServerSchema,
  sshOperationRefSchema,
  sshPersonalTransferSchema,
  sshPtyReadSchema,
  sshPtyResultSchema,
  sshPtySchema,
  sshPtyWriteSchema,
  sshReadFileSchema,
  sshRefSchema,
  sshRemoteSchema,
  sshSaveTextSchema,
  sshSelectionSchema,
  sshServerSchema,
  sshSharedSchema,
  sshSharedUpdateSchema,
  sshSharedWriteSchema,
  sshTerminalSchema,
  sshUploadSchema,
  sshUseServerSchema,
  testSshServerSchema,
} from '../contracts/api/ssh.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const target = terminalRefSchema.pick({ id: true });

export const listSshServersOp = defineOperationContract({
  ...common,
  id: 'ssh.list',
  title: 'op.ssh.list',
  description: 'List personal servers and current connection status',
  input: z.object({}),
  output: z.object({ items: z.array(sshServerSchema), agentAvailable: z.boolean() }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/ssh/servers' },
});

export const discoverSshConfigOp = defineOperationContract({
  ...common,
  id: 'ssh.discoverConfig',
  title: 'op.ssh.discoverConfig',
  description: 'Discover importable hosts from the local OpenSSH config file',
  input: z.object({}),
  output: sshConfigDiscoverySchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/ssh/config-candidates' },
});

export const importSshConfigOp = defineOperationContract({
  ...common,
  id: 'ssh.importConfig',
  title: 'op.ssh.importConfig',
  description: 'Import selected hosts from the local OpenSSH config file',
  input: importSshConfigSchema,
  output: z.object({ items: z.array(sshServerSchema) }),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/ssh/config-import', status: 201 },
});

export const saveSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.save',
  title: 'op.ssh.save',
  description: 'Save a server configuration and its associated projects',
  input: saveSshServerSchema,
  output: sshServerSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/ssh/servers' },
  credentialFields: ['secret'],
});

export const testSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.test',
  title: 'op.ssh.test',
  description: 'Verify identity and check SSH and SFTP availability',
  input: testSshServerSchema,
  output: sshCapabilitiesSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/test' },
  credentialFields: ['secret'],
});

export const connectSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.connect',
  title: 'op.ssh.connect',
  description: 'Authenticate a personal connection to the selected server',
  input: connectSshServerSchema,
  output: sshServerSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/connect' },
  credentialFields: ['secret'],
});

export const disconnectSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.disconnect',
  title: 'op.ssh.disconnect',
  description: 'Disconnect all channels of this server',
  input: target,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/disconnect', status: 204 },
});

export const removeSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.remove',
  title: 'op.ssh.remove',
  description: 'Delete an SSH configuration and its saved secret',
  input: target,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/ssh/servers/:id', status: 204 },
});

export const listSshTerminalsOp = defineOperationContract({
  ...common,
  id: 'ssh.terminals',
  title: 'op.ssh.terminals',
  description: 'List private SSH terminals',
  input: target,
  output: z.object({ items: z.array(sshTerminalSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/ssh/servers/:id/terminals' },
});

export const openSshTerminalOp = defineOperationContract({
  ...common,
  id: 'ssh.openTerminal',
  title: 'op.ssh.openTerminal',
  description: 'Open a private shell with a PTY',
  input: target,
  output: sshTerminalSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/terminals' },
});

export const updateSshTerminalOp = defineOperationContract({
  ...common,
  id: 'ssh.updateTerminal',
  title: 'op.ssh.updateTerminal',
  description: 'Rename or resize a private shell',
  input: terminalUpdateSchema,
  output: sshTerminalSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/ssh/servers/:id/terminals/:terminalId' },
});

export const writeSshTerminalOp = defineOperationContract({
  ...common,
  id: 'ssh.writeTerminal',
  title: 'op.ssh.writeTerminal',
  description: 'Send keystrokes to a private shell',
  input: terminalRefSchema.extend({ data: z.string() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/terminals/:terminalId/input', status: 204 },
  credentialFields: ['data'],
});

export const closeSshTerminalOp = defineOperationContract({
  ...common,
  id: 'ssh.closeTerminal',
  title: 'op.ssh.closeTerminal',
  description: 'Close one private terminal channel',
  input: terminalRefSchema,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/ssh/servers/:id/terminals/:terminalId', status: 204 },
});

export const listSelectedSshOp = defineOperationContract({
  ...common,
  id: 'ssh.selected',
  title: 'op.ssh.selected',
  description: 'List servers and recent activity selected for this conversation',
  input: sshRefSchema.pick({ conversationId: true }),
  output: sshSelectionSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/ssh/conversations/:conversationId' },
});

export const selectSshServerOp = defineOperationContract({
  ...common,
  id: 'ssh.select',
  title: 'op.ssh.select',
  description: 'Select or remove a connected server for this conversation',
  input: sshRefSchema.extend({ selected: z.boolean(), connectionId: z.string().optional() }),
  output: sshSelectionSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/ssh/conversations/:conversationId/servers/:serverId' },
});

export const stopSshActivityOp = defineOperationContract({
  ...common,
  id: 'ssh.stop',
  title: 'op.ssh.stop',
  description: 'Stop a running operation in this conversation',
  input: sshOperationRefSchema,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/conversations/:conversationId/servers/:serverId/operations/:operationId/stop' },
});

export const sshListServersOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  id: 'ssh.list_servers',
  title: 'op.ssh.list_servers',
  description:
    'Discover saved SSH servers. items are selected in this conversation, available are other saved profiles. Use ssh_use_server with the matching serverId to connect.',
  input: z.object({}),
  output: z.object({
    items: z.array(sshModelServerSchema),
    available: z.array(sshAvailableServerSchema),
    currentServerId: z.string().nullable(),
  }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/ssh/actions/servers' },
});

export const sshUseServerOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  id: 'ssh.use_server',
  title: 'op.ssh.use_server',
  description:
    'Connect to a saved SSH server using its configured credentials and remember it for this conversation. Reuse the returned serverId for SSH tools. Authentication stays in the app.',
  assistantOmit: ['profile', 'promptForLogin'],
  input: sshUseServerSchema,
  output: sshModelServerSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/use-server' },
});

export const sshExecOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  id: 'ssh.exec',
  title: 'op.ssh.exec',
  description:
    'Execute one command on the selected Linux server using an independent SSH channel. Returns the exit status and bounded output. Do not replay if the result is unknown',
  assistantOmit: ['target'],
  input: sshExecSchema,
  output: sshExecResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/exec' },
});

export const sshListFilesOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.list_files',
  title: 'op.ssh.list_files',
  description: 'List a page of an SFTP directory on a selected server. Start at . or a specific path.',
  input: sshListFilesSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/ssh/actions/list-files' },
});

export const sshReadFileOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.read_file',
  title: 'op.ssh.read_file',
  description:
    'Read a UTF-8 page over SFTP. Binary files return metadata. Continue at page.next. Request forEdit for a version on longer text.',
  input: sshReadFileSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/ssh/actions/read-file' },
});

export const sshEditFileOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.edit_file',
  title: 'op.ssh.edit_file',
  description:
    'Edit one exact block of a previously read remote text file. Use page.path and page.version. If changed, review the new page before proposing another edit.',
  input: sshEditFileSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/edit-file' },
});

export const saveSshTextOp = defineOperationContract({
  ...common,
  id: 'ssh.saveText',
  title: 'op.ssh.saveText',
  description: 'Save an edited text file to its original server and path',
  input: sshSaveTextSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/files/edit', bodyLimit: DIFF_FILE_MAX_BYTES * 3 },
});

export const sshUploadOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.upload',
  title: 'op.ssh.upload',
  description:
    'Upload directly by attachment_id or workspace reference to an exact remote path over SFTP. Replaces existing files. No local read tool required.',
  input: sshUploadSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/upload' },
});

export const sshDownloadOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.download',
  title: 'op.ssh.download',
  description:
    'Download a remote file or folder via SFTP as a new conversation file. A file card is added automatically.',
  input: sshDownloadSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/ssh/actions/download' },
});

export const browseSshOp = defineOperationContract({
  ...common,
  id: 'ssh.browse',
  title: 'op.ssh.browse',
  description: 'Browse a directory or preview a file on a personal connection',
  input: sshBrowseSchema,
  output: sshFilePageSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/ssh/servers/:id/files' },
});

export const transferSshOp = defineOperationContract({
  ...common,
  id: 'ssh.transfer',
  title: 'op.ssh.transfer',
  description: 'Transfer files between a selected desktop location and a personal connection',
  input: sshPersonalTransferSchema,
  output: sshFileResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/servers/:id/transfers' },
});

export const cancelSshTransferOp = defineOperationContract({
  ...common,
  id: 'ssh.cancelTransfer',
  title: 'op.ssh.cancelTransfer',
  description: 'Stop one personal file transfer',
  input: target.extend({ operationId: z.string() }),
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/ssh/servers/:id/transfers/:operationId/stop', status: 204 },
});

export const sshTerminalOpenOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.terminal_open',
  title: 'op.ssh.terminal_open',
  description: 'Open or return the shared PTY in this conversation. Use ssh_exec for single commands.',
  input: sshRemoteSchema,
  output: sshPtyResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/terminal/open' },
});

export const sshTerminalReadOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.terminal_read',
  title: 'op.ssh.terminal_read',
  description: 'Read actual PTY output including human handoff. Continue with next as cursor.',
  input: sshPtyReadSchema,
  output: sshPtyResultSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/ssh/actions/terminal/read' },
});

export const sshTerminalWriteOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.terminal_write',
  title: 'op.ssh.terminal_write',
  description:
    'Send one exact input block to this shared PTY only when writer is assistant. Read output with ssh_terminal_read. Do not replay rejected input.',
  input: sshPtyWriteSchema,
  output: sshPtyResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/terminal/write' },
});

export const sshTerminalCloseOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: true },
  assistantOmit: ['target'],
  id: 'ssh.terminal_close',
  title: 'op.ssh.terminal_close',
  description: 'Close the shared interactive PTY and end its process. Do not close while the user is in control.',
  input: sshPtySchema,
  output: sshPtyResultSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/ssh/actions/terminal/close' },
});

export const controlSharedSshOp = defineOperationContract({
  ...common,
  id: 'ssh.controlShared',
  title: 'op.ssh.controlShared',
  description: 'Take control, return or close a shared PTY',
  input: sshControlSchema,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: {
    method: 'POST',
    path: '/ssh/conversations/:conversationId/servers/:serverId/terminals/:terminalId/control',
    status: 204,
  },
});

export const updateSharedSshOp = defineOperationContract({
  ...common,
  id: 'ssh.updateShared',
  title: 'op.ssh.updateShared',
  description: 'Resize or rename a shared PTY',
  input: sshSharedUpdateSchema,
  output: sshSharedSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/ssh/conversations/:conversationId/servers/:serverId/terminals/:terminalId' },
});

export const inputSharedSshOp = defineOperationContract({
  ...common,
  credentialFields: ['data'],
  id: 'ssh.inputShared',
  title: 'op.ssh.inputShared',
  description: 'Write user input while in control of a shared PTY',
  input: sshSharedWriteSchema,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: {
    method: 'POST',
    path: '/ssh/conversations/:conversationId/servers/:serverId/terminals/:terminalId/input',
    status: 204,
  },
});

export const sshAssistantContracts = [
  sshListServersOp,
  sshUseServerOp,
  sshExecOp,
  sshListFilesOp,
  sshReadFileOp,
  sshEditFileOp,
  sshUploadOp,
  sshDownloadOp,
  sshTerminalOpenOp,
  sshTerminalReadOp,
  sshTerminalWriteOp,
  sshTerminalCloseOp,
] as const;
export const isSshOperation = (id: string) => sshAssistantContracts.some((op) => op.id === id);
export const sshOperationsContracts = [
  ...sshAssistantContracts,
  controlSharedSshOp,
  updateSharedSshOp,
  inputSharedSshOp,
  browseSshOp,
  saveSshTextOp,
  transferSshOp,
  cancelSshTransferOp,
  listSelectedSshOp,
  selectSshServerOp,
  stopSshActivityOp,
  listSshServersOp,
  discoverSshConfigOp,
  importSshConfigOp,
  saveSshServerOp,
  testSshServerOp,
  connectSshServerOp,
  disconnectSshServerOp,
  removeSshServerOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  updateSshTerminalOp,
  writeSshTerminalOp,
  closeSshTerminalOp,
] as const;
