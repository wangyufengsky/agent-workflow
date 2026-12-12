import { z } from 'zod';
import {
  delegationInputSchema,
  delegationSchema,
  workspaceDiagnosticsSchema,
  workspaceMcpInputSchema,
  workspaceToolsSchema,
} from '../contracts/api/assistant-collaboration.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [], mode: UiMode.Simple } as const;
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
export const collaborationOperations = [
  listDelegationsOp,
  delegateConversationOp,
  stopDelegationOp,
  workspaceToolsOp,
  changeWorkspaceMcpOp,
  workspaceDiagnosticsOp,
] as const;
