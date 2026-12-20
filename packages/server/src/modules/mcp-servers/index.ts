import { mcpServerOperations } from './mcp-servers.operations.ts';
import { createMcpServersService, type McpServersServiceDeps } from './mcp-servers.service.ts';

export function createMcpServersModule(deps: McpServersServiceDeps) {
  const service = createMcpServersService(deps);
  return { service, operations: mcpServerOperations(service) };
}

export type { ManagedOpencodeMcpEntry, McpServersService } from './mcp-servers.service.ts';
