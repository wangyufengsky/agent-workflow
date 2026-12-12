import { z } from 'zod';
import { workspaceActivitySchema } from '../contracts/api/workspace-activity.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';
export const listWorkspaceActivityOp = defineOperationContract({
  id: 'assistant.workspaceActivity',
  title: 'op.assistant.workspaceActivity',
  description: 'Inspect active development workspaces, terminal counts and Git changes',
  mode: UiMode.Simple,
  expose: { palette: false, assistant: false },
  credentialFields: [],
  input: z.object({ projectId: z.string().optional() }),
  output: z.object({ items: z.array(workspaceActivitySchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/development/activity' },
});
