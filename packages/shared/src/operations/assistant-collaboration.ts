import { z } from 'zod';
import {
  collaborationSchema,
  collaborationSourceInput,
  collaborationSourceSchema,
  conversationOriginSchema,
  delegationInputSchema,
  delegationSchema,
  sessionMessageSchema,
  workspaceDiagnosticsSchema,
  workspaceMcpInputSchema,
  workspaceToolsSchema,
} from '../contracts/api/assistant-collaboration.ts';
import { createDeckRequestSchema, deckSchema } from '../contracts/api/decks.ts';
import { askKnowledgeRequestSchema, knowledgeConversationSchema } from '../contracts/api/knowledge.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const path = '/assistant/conversations/:id/delegations';
const tools = '/assistant/conversations/:id/workspace-tools';
const ref = delegationInputSchema.pick({ id: true });
export const listDelegationsOp = defineOperationContract({
  ...common,
  id: 'assistant.listDelegations',
  title: 'op.assistant.listDelegations',
  description: 'List delegated work and returned results',
  input: ref,
  output: z.object({ parentId: z.string().optional(), items: z.array(delegationSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path },
});
export const delegateConversationOp = defineOperationContract({
  ...common,
  id: 'assistant.delegateConversation',
  title: 'op.assistant.delegateConversation',
  description: 'Delegate a selected goal to a development conversation',
  input: delegationInputSchema,
  output: delegationSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path, status: 201 },
});
export const stopDelegationOp = defineOperationContract({
  ...common,
  id: 'assistant.stopDelegation',
  title: 'op.assistant.stopDelegation',
  description: 'Stop one or all pending delegations',
  input: ref.extend({ delegationId: z.string().min(1).optional() }),
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: path + '/stop', status: 204 },
});
export const workspaceToolsOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceTools',
  title: 'op.assistant.workspaceTools',
  description: 'Inspect workspace integrations and session visibility',
  input: ref,
  output: workspaceToolsSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: tools },
});
export const changeWorkspaceMcpOp = defineOperationContract({
  ...common,
  id: 'assistant.changeWorkspaceMcp',
  title: 'op.assistant.changeWorkspaceMcp',
  description: 'Control a workspace connection or conversation grant',
  input: workspaceMcpInputSchema,
  output: workspaceToolsSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: tools + '/mcp' },
});
export const workspaceDiagnosticsOp = defineOperationContract({
  ...common,
  id: 'assistant.workspaceDiagnostics',
  title: 'op.assistant.workspaceDiagnostics',
  description: 'Read language diagnostics from the selected files',
  input: ref.extend({ paths: z.array(z.string().min(1)).min(1) }),
  output: workspaceDiagnosticsSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: tools + '/diagnostics' },
});
export const listCollaborationsOp = defineOperationContract({
  ...common,
  id: 'assistant.listCollaborations',
  title: 'op.assistant.listCollaborations',
  description: 'List work started from one conversation or search its titles across conversations',
  input: z
    .object({ id: z.string().min(1).optional(), query: z.string().trim().min(1).optional() })
    .refine((v) => v.id !== undefined || v.query !== undefined),
  output: z.object({ items: z.array(collaborationSchema), messages: z.array(sessionMessageSchema).optional() }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/collaborations' },
});
export const collaborationSourceOp = defineOperationContract({
  ...common,
  id: 'assistant.collaborationSource',
  title: 'op.assistant.collaborationSource',
  description: 'Locate the original assistant message for an object',
  input: collaborationSourceInput,
  output: z.object({ source: collaborationSourceSchema.nullable() }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/collaborations/source' },
});
export const askFromConversationOp = defineOperationContract({
  ...common,
  id: 'assistant.askFromConversation',
  title: 'op.assistant.askFromConversation',
  description: 'Start a knowledge question from the selected conversation',
  input: z.object({ source: conversationOriginSchema, question: askKnowledgeRequestSchema }),
  output: knowledgeConversationSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/collaborations/knowledge', status: 201 },
});
export const createDeckFromConversationOp = defineOperationContract({
  ...common,
  id: 'assistant.createDeckFromConversation',
  title: 'op.assistant.createDeckFromConversation',
  description: 'Start a presentation from the selected conversation',
  input: z.object({ source: conversationOriginSchema, deck: createDeckRequestSchema }),
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/collaborations/decks', status: 201 },
});
export const collaborationOperations = [
  listCollaborationsOp,
  collaborationSourceOp,
  askFromConversationOp,
  createDeckFromConversationOp,
  listDelegationsOp,
  delegateConversationOp,
  stopDelegationOp,
  workspaceToolsOp,
  changeWorkspaceMcpOp,
  workspaceDiagnosticsOp,
] as const;
