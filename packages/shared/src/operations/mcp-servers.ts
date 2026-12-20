import { z } from 'zod';
import {
  createManagedMcpServerInputSchema,
  managedMcpServerSchema,
  testManagedMcpServerResponseSchema,
  updateManagedMcpServerInputSchema,
} from '../contracts/api/mcp-servers.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const byId = z.object({ id: z.string() });
const common = { expose: { palette: false, assistant: false } } as const;

export const listManagedMcpServersOp = defineOperationContract({
  ...common,
  id: 'mcpServers.list',
  title: 'op.mcpServers.list',
  description: 'List app-managed external MCP servers without secret values',
  input: z.object({}),
  output: z.object({ items: z.array(managedMcpServerSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/mcp-servers' },
  credentialFields: [],
});

export const createManagedMcpServerOp = defineOperationContract({
  ...common,
  id: 'mcpServers.create',
  title: 'op.mcpServers.create',
  description: 'Create an app-managed external MCP server injected into opencode',
  input: createManagedMcpServerInputSchema,
  output: managedMcpServerSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/mcp-servers', status: 201 },
  credentialFields: ['env', 'headers'],
});

export const updateManagedMcpServerOp = defineOperationContract({
  ...common,
  id: 'mcpServers.update',
  title: 'op.mcpServers.update',
  description: 'Update an app-managed external MCP server; secrets change only when provided',
  input: updateManagedMcpServerInputSchema,
  output: managedMcpServerSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/mcp-servers/:id' },
  credentialFields: ['env', 'headers'],
});

export const deleteManagedMcpServerOp = defineOperationContract({
  ...common,
  id: 'mcpServers.delete',
  title: 'op.mcpServers.delete',
  description: 'Delete an app-managed external MCP server and its stored secrets',
  input: byId,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/mcp-servers/:id', status: 204 },
  credentialFields: [],
});

export const testManagedMcpServerOp = defineOperationContract({
  ...common,
  id: 'mcpServers.test',
  title: 'op.mcpServers.test',
  description: 'Test connectivity to an app-managed external MCP server and discover its tools',
  input: byId,
  output: testManagedMcpServerResponseSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/mcp-servers/:id/test' },
  credentialFields: [],
});
