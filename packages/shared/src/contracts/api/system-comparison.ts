import { z } from 'zod';

export const ComparisonStep = {
  Inventory: 'transaction_inventory',
  Rules: 'rule_compare',
  Report: 'compare_report',
} as const;
export type ComparisonStep = (typeof ComparisonStep)[keyof typeof ComparisonStep];

export const COMPARISON_STEPS: readonly ComparisonStep[] = Object.values(ComparisonStep);

export const ComparisonSide = { Old: 'old', New: 'new' } as const;
export const TransactionMapping = {
  Mapped: 'mapped',
  Added: 'added',
  Retired: 'retired',
  Unmatched: 'unmatched',
  Pending: 'pending',
} as const;
export const ComparisonVerdict = {
  Same: 'same',
  ExpectedChange: 'expected_change',
  SuspectedRegression: 'suspected_regression',
  InsufficientEvidence: 'insufficient_evidence',
} as const;
export const ComparisonBasisKind = { Clause: 'clause', Approver: 'approver' } as const;
export const ComparisonEvidenceType = { Replayed: 'replayed', Historical: 'historical', Static: 'static' } as const;

const text = z.string().trim().min(1);
const evidenceSchema = z.object({ side: z.enum(ComparisonSide), path: text, line: z.int().positive() });
const citations = z.array(evidenceSchema).min(1);
const rowNumber = z.int().positive();
export const transactionRowSchema = z
  .object({
    oldId: text.nullable(),
    newId: text.nullable(),
    status: z.enum(TransactionMapping),
    evidence: citations,
  })
  .refine(
    ({ oldId, newId, status }) => {
      if (status === TransactionMapping.Mapped) return oldId !== null && newId !== null;
      if (status === TransactionMapping.Added) return oldId === null && newId !== null;
      if (status === TransactionMapping.Retired) return oldId !== null && newId === null;
      return oldId !== null || newId !== null;
    },
    { message: 'Use both IDs for mapped rows and only the existing ID for added or retired rows', path: ['status'] },
  );
export type TransactionRow = z.infer<typeof transactionRowSchema>;

const inventory = z.object({
  stage: z.literal(ComparisonStep.Inventory),
  rows: z.array(transactionRowSchema),
  gaps: z.array(text),
});
const ruleRow = z.object({ row: rowNumber, comparison: text, evidence: citations });
const reportRow = z
  .object({
    row: rowNumber,
    verdict: z.enum(ComparisonVerdict),
    evidenceType: z.enum(ComparisonEvidenceType),
    reason: text,
    expectedBy: z.object({ kind: z.enum(ComparisonBasisKind), reference: text }).optional(),
    evidence: citations,
  })
  .refine(({ verdict, expectedBy }) => verdict !== ComparisonVerdict.ExpectedChange || expectedBy !== undefined, {
    path: ['expectedBy'],
    message: 'Give the protocol clause or business approver when the verdict is expected_change',
  });
export const comparisonSubmissionSchema = z.discriminatedUnion('stage', [
  inventory,
  z.object({ stage: z.literal(ComparisonStep.Rules), rows: z.array(ruleRow) }),
  z.object({ stage: z.literal(ComparisonStep.Report), rows: z.array(reportRow) }),
]);
export type ComparisonSubmission = z.infer<typeof comparisonSubmissionSchema>;

export const replayBindingsSchema = z.array(z.object({ sceneId: text, row: rowNumber.nullable() }));

export const comparisonAcceptanceSchema = z.object({
  rows: z.array(transactionRowSchema),
  selectedRows: z.array(rowNumber),
  submittedAttempt: z.int().nonnegative(),
  replayBindings: replayBindingsSchema.optional(),
});
export type ComparisonAcceptance = z.infer<typeof comparisonAcceptanceSchema>;

const numberedTransaction = transactionRowSchema.safeExtend({ row: rowNumber });
export const comparisonInputSchema = z.object({
  totalRows: z.int().nonnegative(),
  gaps: z.array(text),
  transactions: z.array(numberedTransaction),
  rules: z.array(ruleRow).optional(),
});
export const comparisonReportSchema = z.object({
  totalRows: z.int().nonnegative(),
  gaps: z.array(text),
  rows: z.array(reportRow.safeExtend({ transaction: transactionRowSchema, rule: ruleRow })),
});
export type ComparisonReport = z.infer<typeof comparisonReportSchema>;
