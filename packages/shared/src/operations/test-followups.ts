import { z } from 'zod';
import { replayDispositionSchema, replayReportSelectionSchema } from '../contracts/api/comparison-replay.ts';
import { InputRef } from '../enums/entity.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const selection = z.object({ taskId: z.string(), executionIds: z.array(z.string().min(1)).min(1).max(100) });
const common = {
  expose: { palette: false, assistant: true },
  credentialFields: [],
  mode: UiMode.Simple,
  refs: { taskId: InputRef.Task },
  risk: OperationRisk.Write,
  output: z.object({ taskId: z.string() }),
} as const;

export const functionalTestRepairOp = defineOperationContract({
  ...common,
  id: 'functionalTest.repair',
  title: 'op.functionalTest.repair',
  description:
    'Create or find a linked bugfix task from failed executions with their tested baseline, requests, assertions, service/module IDs and masked failure evidence.',
  input: selection,
  http: { method: 'POST', path: '/tasks/:taskId/functional-test/repair' },
});
export const functionalTestRerunOp = defineOperationContract({
  ...common,
  id: 'functionalTest.rerun',
  title: 'op.functionalTest.rerun',
  description:
    'Rerun the specified cases and their original assertions at the chosen commit or branch with their original compound and freshly allocated service endpoints. Returns the linked functional test task.',
  input: selection.extend({ ref: z.string().trim().min(1).max(255) }),
  http: { method: 'POST', path: '/tasks/:taskId/functional-test/rerun' },
});

const comparisonReport = z.object({ taskId: z.string(), nodeId: z.string() });
const comparisonSelection = comparisonReport.extend({ selection: z.array(replayReportSelectionSchema).min(1) });

export const comparisonReplayDispositionOp = defineOperationContract({
  ...common,
  refs: { ...common.refs, nodeId: InputRef.Node },
  id: 'comparison.disposition',
  title: 'op.comparison.disposition',
  description: 'Record a user decision and its reason on the selected replay difference.',
  input: comparisonReport.extend({ disposition: replayDispositionSchema }),
  output: z.object({ saved: z.literal(true) }),
  http: { method: 'POST', path: '/tasks/:taskId/comparison/disposition' },
});
export const comparisonReplayRepairOp = defineOperationContract({
  ...common,
  refs: { ...common.refs, nodeId: InputRef.Node },
  id: 'comparison.repair',
  title: 'op.comparison.repair',
  description: 'Create a linked bugfix task using the selected replay differences.',
  input: comparisonSelection,
  http: { method: 'POST', path: '/tasks/:taskId/comparison/repair' },
});
export const comparisonReplayRetestOp = defineOperationContract({
  ...common,
  refs: { ...common.refs, nodeId: InputRef.Node },
  id: 'comparison.retest',
  title: 'op.comparison.retest',
  description: 'Replay the selected source scenarios against an updated new-system commit.',
  input: comparisonSelection.extend({ ref: z.string().trim().min(1).max(255) }),
  http: { method: 'POST', path: '/tasks/:taskId/comparison/retest' },
});
