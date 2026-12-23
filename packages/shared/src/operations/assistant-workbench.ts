import { z } from 'zod';
import {
  assistantTodoSchema,
  workspaceChangesSchema,
  workspaceDiffSideSchema,
  workspaceFileSchema,
} from '../contracts/api/assistant-workbench.ts';
import { contextCompactionSchema } from '../contracts/api/context.ts';
import { fileDiffSchema } from '../contracts/api/git.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const conversation = z.object({ id: z.string() });
const scope = conversation.extend({ workspaceId: z.string() });
const file = scope.extend({ path: z.string().min(1) });

// 文件浏览与差异查看允许普通对话读项目；行引用仍要求真实开发工作区。
const repository = conversation.extend({
  workspaceId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
});
function oneRoot(input: z.infer<typeof repository> & { source?: string | undefined }) {
  return [input.workspaceId, input.projectId, input.source].filter(Boolean).length === 1;
}

export const listWorkspaceFilesOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceFiles',
  title: 'op.assistant.workspaceFiles',
  description: 'List a workspace directory or search a workspace by path',
  input: repository
    .extend({
      path: z.string().optional(),
      q: z.string().optional(),
      mode: z.literal('paths').optional(),
    })
    .refine(oneRoot),
  output: z.object({ items: z.array(z.object({ path: z.string(), directory: z.boolean() })) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/workspace/files' },
});

export const readWorkspaceFileOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceFile',
  title: 'op.assistant.workspaceFile',
  description: 'Preview a workspace file and get its content version',
  input: repository.extend({ path: file.shape.path, source: z.literal('conversation').optional() }).refine(oneRoot),
  output: workspaceFileSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/workspace/file' },
});

export const getWorkspaceChangesOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceChanges',
  title: 'op.assistant.workspaceChanges',
  description: 'Inspect the actual status of the active workspace or project working tree',
  input: repository.refine(oneRoot),
  output: workspaceChangesSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/workspace/changes' },
});

export const getWorkspaceDiffOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceDiff',
  title: 'op.assistant.workspaceDiff',
  description: 'Inspect the selected change including untracked and conflicted files',
  input: repository.extend({ path: file.shape.path, side: workspaceDiffSideSchema }).refine(oneRoot),
  output: fileDiffSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/workspace/diff' },
});

export const getAssistantTodosOp = defineOperationContract({
  ...common,
  id: 'assistant.todos',
  title: 'op.assistant.todos',
  description: 'Read the current session todo list',
  input: conversation,
  output: z.object({ items: z.array(assistantTodoSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/todos' },
});

export const listCompactionsOp = defineOperationContract({
  ...common,
  id: 'assistant.listCompactions',
  title: 'op.assistant.listCompactions',
  description: 'Read handoffs for this conversation in chronological order',
  input: conversation,
  output: z.object({ items: z.array(contextCompactionSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/conversations/:id/compactions' },
});

export const compactAssistantOp = defineOperationContract({
  ...common,
  id: 'assistant.compact',
  title: 'op.assistant.compact',
  description: 'Compact the current session without removing its history',
  input: conversation,
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/conversations/:id/compact' },
});
