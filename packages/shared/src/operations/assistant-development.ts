import { z } from 'zod';
import { assistantConversationSchema } from '../contracts/api/assistant.ts';
import {
  developmentAgentSchema,
  developmentProjectSchema,
  openDevelopmentConversationSchema,
  saveDevelopmentAgentSchema,
} from '../contracts/api/assistant-development.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [], mode: UiMode.Simple } as const;
const project = z.object({ projectId: z.string().min(1) });
export const listDevelopmentWorkspacesOp = defineOperationContract({
  ...common,
  id: 'assistant.listDevelopmentWorkspaces',
  title: 'op.assistant.listDevelopmentWorkspaces',
  description: 'Inspect project and development worktrees, local changes and active owners',
  input: project.extend({ sourceId: z.string().optional() }),
  output: developmentProjectSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/development/workspaces' },
});
export const openDevelopmentConversationOp = defineOperationContract({
  ...common,
  id: 'assistant.openDevelopmentConversation',
  title: 'op.assistant.openDevelopmentConversation',
  description: 'Create a conversation attached to the chosen project or isolated worktree',
  input: openDevelopmentConversationSchema,
  output: assistantConversationSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/development/conversations', status: 201 },
});
export const releaseDevelopmentWorkspaceOp = defineOperationContract({
  ...common,
  id: 'assistant.releaseDevelopmentWorkspace',
  title: 'op.assistant.releaseDevelopmentWorkspace',
  description: 'Release an idle, clean managed worktree while keeping its branch and chat history',
  input: z.object({ id: z.uuid(), outputsRevision: z.string().optional() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/assistant/development/workspaces/:id' },
});
export const listDevelopmentAgentsOp = defineOperationContract({
  ...common,
  id: 'assistant.listDevelopmentAgents',
  title: 'op.assistant.listDevelopmentAgents',
  description: 'List the available development agents for the project',
  input: project,
  output: z.object({ items: z.array(developmentAgentSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/development/agents' },
});
export const saveDevelopmentAgentOp = defineOperationContract({
  ...common,
  id: 'assistant.saveDevelopmentAgent',
  title: 'op.assistant.saveDevelopmentAgent',
  description: 'Create or update a personal or project development agent',
  input: saveDevelopmentAgentSchema,
  output: developmentAgentSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/assistant/development/agents' },
});
export const deleteDevelopmentAgentOp = defineOperationContract({
  ...common,
  id: 'assistant.deleteDevelopmentAgent',
  title: 'op.assistant.deleteDevelopmentAgent',
  description: 'Delete a custom agent that is no longer selected',
  input: z.object({ id: z.uuid() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/assistant/development/agents/:id' },
});
export const trustDevelopmentProjectOp = defineOperationContract({
  ...common,
  id: 'assistant.trustDevelopmentProject',
  title: 'op.assistant.trustDevelopmentProject',
  description: 'Allow or revoke execution of project OpenCode configuration',
  input: project.extend({ trusted: z.boolean() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'PUT', path: '/assistant/development/trust' },
});
export const developmentOperations = [
  trustDevelopmentProjectOp,
  listDevelopmentWorkspacesOp,
  openDevelopmentConversationOp,
  releaseDevelopmentWorkspaceOp,
  listDevelopmentAgentsOp,
  saveDevelopmentAgentOp,
  deleteDevelopmentAgentOp,
] as const;
