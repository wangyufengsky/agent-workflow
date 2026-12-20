import {
  AppError,
  acceptMemoryCandidateOp,
  assistantMemoryContentSchema,
  assistantMemoryInputSchema,
  assistantToolName,
  createAssistantMemoryOp,
  deleteAssistantMemoryOp,
  dismissMemoryCandidateOp,
  ErrorCode,
  listAssistantMemoriesOp,
  listMemoryCandidatesOp,
  updateAssistantMemoryOp,
} from '@aw/shared';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import { implement } from '../../core/operations/operations.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { Confirmations } from './assistant.confirmations.ts';
import type { AssistantMemory } from './assistant.memory.ts';
import type { MemoryCandidatesService } from './assistant.memory-candidates.ts';
import type { AssistantTool } from './assistant.tools.ts';

export function assistantMemoryOperations(memory: AssistantMemory, candidates: MemoryCandidatesService) {
  return [
    implement(listAssistantMemoriesOp, () => ({ items: memory.list() })),
    implement(createAssistantMemoryOp, ({ projectId, content }) => memory.create(projectId, content)),
    implement(updateAssistantMemoryOp, ({ id, content }) => memory.update(id, content)),
    implement(deleteAssistantMemoryOp, ({ id }) => memory.delete(id)),
    implement(listMemoryCandidatesOp, (query) => ({ items: candidates.list(query) })),
    implement(acceptMemoryCandidateOp, ({ id, content }) => candidates.accept(id, content)),
    implement(dismissMemoryCandidateOp, ({ id }) => candidates.dismiss(id)),
  ];
}

export function saveConfirmedMemory(memory: AssistantMemory, conversationId: string, input: unknown) {
  const { projectId, content } = parseInput(assistantMemoryInputSchema, input);
  return memory.create(projectId, content, conversationId);
}

const proposalSchema = z.strictObject({
  scope: z.enum(['personal', 'project']),
  content: assistantMemoryContentSchema,
});

export function proposeMemoryTool(confirmations: Confirmations, projects: ProjectsService): AssistantTool {
  return {
    name: assistantToolName(createAssistantMemoryOp.id),
    description:
      'Propose saving a short, reusable memory the user asked to keep. Project scope uses this conversation’s bound project. Saving follows the conversation approval mode.',
    input: proposalSchema,
    handler(input, { conversation }) {
      const { scope, content } = parseInput(proposalSchema, input);
      const projectId = scope === 'project' ? conversation.projectId : null;
      if (scope === 'project') {
        if (projectId === null)
          throw new AppError(ErrorCode.ValidationFailed, 'Project memory requires a project-bound conversation');
        projects.getRecord(projectId);
      }
      return confirmations.dispatch(conversation.id, createAssistantMemoryOp.id, { projectId, content });
    },
  };
}
