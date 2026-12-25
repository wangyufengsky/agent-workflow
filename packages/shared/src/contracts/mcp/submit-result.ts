import { z } from 'zod';
import {
  NODE_HANDOFF_ITEMS_MAX,
  REQUIREMENT_NOTE_MAX_CHARS,
  RESULT_SUMMARY_MAX_CHARS,
} from '../../constants/limits.ts';
import { RequirementConclusion } from '../../enums/requirement.ts';
import { performanceDiagnosisSchema } from '../api/performance.ts';
import { comparisonSubmissionSchema } from '../api/system-comparison.ts';
import { taskCodeReviewInputSchema } from '../api/task-code-review.ts';
import { nodeHandoffSchema } from './node-handoff.ts';

/** `submit_result` (12 §6.5). */
export const submitResultInputSchema = z.object({
  summary: z.string().min(1).max(RESULT_SUMMARY_MAX_CHARS).describe('What you did, in Markdown'),
  changes: z
    .array(z.object({ path: z.string().min(1), description: z.string().min(1) }))
    .optional()
    .describe('Files you changed and why'),
  assumptions: z.array(z.string().min(1)).optional().describe('Assumptions you made instead of asking the user'),
  notes: z.string().optional().describe('Anything later steps or the user should know'),
  code_review: taskCodeReviewInputSchema
    .optional()
    .describe(
      'For built-in code, version and security review steps. Give the exact full Git commit IDs you reviewed and structured findings. Use an empty findings array when no issues were found.',
    ),
  performanceDiagnosis: performanceDiagnosisSchema
    .optional()
    .describe(
      'Required for performance diagnosis. Cite input evidence, distinguish alternatives, list missing measurements, and optionally suggest independent experiments.',
    ),
  comparison: comparisonSubmissionSchema
    .optional()
    .describe('Required by structured system_compare steps. Use the stage named in the step instructions.'),
  handoff: nodeHandoffSchema
    .optional()
    .describe(
      `Short, evidenced handoff for dependent steps. Include at most ${NODE_HANDOFF_ITEMS_MAX} items per list.`,
    ),
  self_check: z
    .object({ tests_run: z.boolean(), tests_passed: z.boolean().optional(), details: z.string().optional() })
    .optional()
    .describe('Whether you ran the tests yourself and how it went'),
  requirement_results: z
    .array(
      z.object({
        item_id: z.string().min(1),
        conclusion: z.enum([RequirementConclusion.Pass, RequirementConclusion.Fail, RequirementConclusion.Unverified]),
        note: z.string().min(1).max(REQUIREMENT_NOTE_MAX_CHARS),
      }),
    )
    .optional()
    .describe(
      'Omit entirely, even an empty array, outside 核验验收清单. In that step give a conclusion and basis for each ai_review item.',
    ),
});
export const submitBrowserReportInputSchema = submitResultInputSchema.pick({ summary: true, notes: true }).strict();
export type SubmitResultInput = z.infer<typeof submitResultInputSchema>;

export const ResultNext = {
  Verifying: 'verifying',
  AwaitingAcceptance: 'awaiting_acceptance',
  Done: 'done',
} as const;
export type ResultNext = (typeof ResultNext)[keyof typeof ResultNext];

export const submitResultOutputSchema = z.object({ accepted: z.literal(true), next: z.enum(ResultNext) });
