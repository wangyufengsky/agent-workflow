import { z } from 'zod';
import {
  acceptMemoryCandidateInputSchema,
  assistantMemoryContentSchema,
  assistantMemoryInputSchema,
  assistantMemorySchema,
  listMemoryCandidatesQuerySchema,
  memoryCandidateSchema,
} from '../contracts/api/assistant-memory.ts';
import { InputRef } from '../enums/entity.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;

export const listAssistantMemoriesOp = defineOperationContract({
  ...common,
  id: 'memory.list',
  title: 'op.memory.list',
  description: 'List personal and project memories for the memory manager',
  input: z.object({}),
  output: z.object({ items: z.array(assistantMemorySchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/memories' },
});

export const createAssistantMemoryOp = defineOperationContract({
  ...common,
  id: 'memory.create',
  title: 'op.memory.create',
  description: 'Save an assistant memory with the user’s approval',
  input: assistantMemoryInputSchema,
  output: assistantMemorySchema,
  refs: { projectId: InputRef.Project },
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/assistant/memories', status: 201 },
});

export const updateAssistantMemoryOp = defineOperationContract({
  ...common,
  id: 'memory.update',
  title: 'op.memory.update',
  description: 'Edit the content of an assistant memory',
  input: z.object({ id: z.string(), content: assistantMemoryContentSchema }),
  output: assistantMemorySchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/assistant/memories/:id' },
});

export const deleteAssistantMemoryOp = defineOperationContract({
  ...common,
  id: 'memory.delete',
  title: 'op.memory.delete',
  description: 'Delete an assistant memory',
  input: z.object({ id: z.string() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/assistant/memories/:id' },
});

export const listMemoryCandidatesOp = defineOperationContract({
  ...common,
  id: 'memory.listCandidates',
  title: 'op.memory.listCandidates',
  description: 'List extracted project memory candidates awaiting confirmation',
  input: listMemoryCandidatesQuerySchema,
  output: z.object({ items: z.array(memoryCandidateSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/memory-candidates' },
});

export const acceptMemoryCandidateOp = defineOperationContract({
  ...common,
  id: 'memory.acceptCandidate',
  title: 'op.memory.acceptCandidate',
  description: 'Accept an extracted project memory candidate and save it to project memories',
  input: acceptMemoryCandidateInputSchema,
  output: z.object({ candidate: memoryCandidateSchema, memory: assistantMemorySchema }),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/memory-candidates/:id/accept' },
});

export const dismissMemoryCandidateOp = defineOperationContract({
  ...common,
  id: 'memory.dismissCandidate',
  title: 'op.memory.dismissCandidate',
  description: 'Dismiss an extracted project memory candidate',
  input: z.object({ id: z.string() }),
  output: memoryCandidateSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/memory-candidates/:id/dismiss' },
});
