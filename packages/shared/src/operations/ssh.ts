import { z } from 'zod';
import { terminalRefSchema, terminalUpdateSchema } from '../contracts/api/assistant-terminals.ts';
import {
  connectSshServerSchema,
  saveSshServerSchema,
  sshCapabilitiesSchema,
  sshServerSchema,
  sshTerminalSchema,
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

export const sshOperationsContracts = [
  listSshServersOp,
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
