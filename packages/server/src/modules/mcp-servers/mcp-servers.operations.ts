import {
  createManagedMcpServerOp,
  deleteManagedMcpServerOp,
  listManagedMcpServersOp,
  testManagedMcpServerOp,
  updateManagedMcpServerOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { McpServersService } from './mcp-servers.service.ts';

export function mcpServerOperations(service: McpServersService) {
  return [
    implement(listManagedMcpServersOp, () => ({ items: service.list() })),
    implement(createManagedMcpServerOp, (input) => service.create(input)),
    implement(updateManagedMcpServerOp, (input) => service.update(input)),
    implement(deleteManagedMcpServerOp, ({ id }) => service.remove(id)),
    implement(testManagedMcpServerOp, ({ id }) => service.test(id)),
  ];
}
