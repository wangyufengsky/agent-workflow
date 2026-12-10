import { z } from 'zod';
import { comparisonInputSchema, replayBindingsSchema } from './system-comparison.ts';

export const COMPARISON_REPLAY_STEP = 'replay';

const text = z.string().trim().min(1);
const version = z.int().positive();
const pointer = z.string().regex(/^(?:\/(?:[^~/]|~[01])*)+$/u, 'Use a JSON pointer such as /response/id');
const target = z.object({ target: text, parameters: z.json().optional() });
const rule = z.object({ path: pointer, reason: text });
export const replayScenarioSchema = z.object({
  input: z.json(),
  old: target,
  new: target,
  ignore: z.array(rule).optional(),
  tolerances: z.array(rule.extend({ maxDelta: z.number().nonnegative() })).optional(),
});
export type ReplayScenario = z.infer<typeof replayScenarioSchema>;

export const replaySelectionSchema = z
  .object({
    taskId: text,
    caseId: text,
    version,
    oldId: text.nullable(),
    newId: text.nullable(),
  })
  .refine(({ oldId, newId }) => oldId !== null || newId !== null, {
    path: ['newId'],
    message: 'Identify the old or new transaction',
  });
export type ReplaySelection = z.infer<typeof replaySelectionSchema>;
export const replayScenarioKey = ({
  taskId,
  caseId,
  version,
}: Pick<ReplaySelection, 'taskId' | 'caseId' | 'version'>) => JSON.stringify([taskId, caseId, version]);

const scenario = replaySelectionSchema.safeExtend({ title: text, scenario: replayScenarioSchema });
export const comparisonReplaySchema = z.object({
  command: text,
  scenarios: z.array(scenario).min(1),
  source: z
    .object({ nodeId: text, staticCommit: text, input: comparisonInputSchema, bindings: replayBindingsSchema })
    .optional(),
});
export type ComparisonReplay = z.infer<typeof comparisonReplaySchema>;

export const replayOutputSchema = z.object({
  response: z.json(),
  downstreamCalls: z.array(z.json()).optional(),
  dbSnapshot: z.json().optional(),
  build: text.optional(),
});
const side = z.union([z.object({ output: replayOutputSchema }), z.object({ error: text })]);
const difference = z.object({
  path: pointer,
  old: z.json().optional(),
  new: z.json().optional(),
});
export const replayEvidenceSchema = z.array(
  z.object({
    id: text,
    taskId: text,
    caseId: text,
    version,
    title: text,
    row: version,
    old: side,
    new: side,
    differences: z.array(difference),
    scenario: replayScenarioSchema,
  }),
);
export type ReplayEvidence = z.infer<typeof replayEvidenceSchema>;

export const replayReportSelectionSchema = z.object({ sceneId: text, path: pointer.optional() });
export const ReplayDisposition = { Accepted: 'accepted', Fix: 'fix' } as const;
export const replayDispositionSchema = z.object({
  sceneId: text,
  path: pointer,
  decision: z.enum(ReplayDisposition),
  reason: text,
});
export type ReplayDisposition = z.infer<typeof replayDispositionSchema>;
