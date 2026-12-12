import { z } from 'zod';
import { assistantConversationSchema } from '../contracts/api/assistant.ts';
import {
  assistantHistoryStateSchema,
  assistantTurnDiffSchema,
  forkAssistantMessageSchema,
  historyPreviewSchema,
  historySelectionSchema,
} from '../contracts/api/assistant-history.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [], mode: UiMode.Simple } as const;
const path = '/assistant/conversations/:id/edits';
const input = z.object({ id: z.string() });
export const getAssistantHistoryOp = defineOperationContract({
  ...common,
  id: 'assistant.history',
  title: 'op.assistant.history',
  description: 'Inspect conversation ancestry and reversible edits',
  input,
  output: assistantHistoryStateSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path },
});
export const getAssistantTurnDiffOp = defineOperationContract({
  ...common,
  id: 'assistant.turnDiff',
  title: 'op.assistant.turnDiff',
  description: 'Inspect the latest turn’s own file edits',
  input,
  output: assistantTurnDiffSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: path + '/diff' },
});
export const forkAssistantMessageOp = defineOperationContract({
  ...common,
  id: 'assistant.fork',
  title: 'op.assistant.fork',
  description: 'Branch from a completed conversation message',
  input: forkAssistantMessageSchema,
  output: assistantConversationSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: path + '/fork', status: 201 },
});
export const previewAssistantHistoryOp = defineOperationContract({
  ...common,
  id: 'assistant.historyPreview',
  title: 'op.assistant.historyPreview',
  description: 'Preview a contiguous range of file changes and conflicts',
  input: historySelectionSchema,
  output: historyPreviewSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: path + '/preview' },
});
const apply = historySelectionSchema.omit({ redo: true }).extend({ revision: z.string() });
export const undoAssistantTurnOp = defineOperationContract({
  ...common,
  id: 'assistant.undo',
  title: 'op.assistant.undo',
  description: 'Restore the verified file versions from before the selected turns',
  input: apply,
  output: assistantHistoryStateSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: path + '/undo' },
});
export const redoAssistantTurnOp = defineOperationContract({
  ...common,
  id: 'assistant.redo',
  title: 'op.assistant.redo',
  description: 'Reapply the last reverted range after conflict detection',
  input: apply,
  output: assistantHistoryStateSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: path + '/redo' },
});
export const assistantHistoryOperations = [
  getAssistantHistoryOp,
  getAssistantTurnDiffOp,
  forkAssistantMessageOp,
  previewAssistantHistoryOp,
  undoAssistantTurnOp,
  redoAssistantTurnOp,
] as const;
