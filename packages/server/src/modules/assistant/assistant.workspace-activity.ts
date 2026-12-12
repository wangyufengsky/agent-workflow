import { listWorkspaceActivityOp } from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { AssistantService } from './assistant.service.ts';
export function workspaceActivityOperations(conversations: AssistantService) {
  return [
    implement(listWorkspaceActivityOp, async ({ projectId }) => ({
      items: await conversations.development.activity(projectId, conversations.terminals.owners),
    })),
  ];
}
