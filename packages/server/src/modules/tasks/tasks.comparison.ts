import {
  AppError,
  type ComparisonAcceptance,
  type ComparisonReport,
  ComparisonSide,
  ComparisonStep,
  type ComparisonSubmission,
  ErrorCode,
  type NodeDetailDTO,
  NodeKind,
  type NodeResult,
  NodeStatus,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  type WorkflowDTO,
} from '@aw/shared';
import type { Node } from '../nodes/index.ts';

export function comparisonReportStep(workflow: WorkflowDTO) {
  if (workflow.key === SYSTEM_COMPARE_WORKFLOW_KEY)
    return workflow.definition.template?.nodes.find((node) => node.key === ComparisonStep.Report);
}

export function comparisonStep(workflow: WorkflowDTO, node: Pick<Node, 'key' | 'kind'>): ComparisonStep | undefined {
  if (comparisonReportStep(workflow) === undefined) return undefined;
  if (node.kind === NodeKind.Revise) return ComparisonStep.Report;
  return Object.values(ComparisonStep).find((step) => step === node.key);
}

export function latestComparisonReport(nodes: readonly Node[]) {
  return nodes.findLast(
    (node) => node.status === NodeStatus.Done && node.result?.comparison?.stage === ComparisonStep.Report,
  );
}

function invalidComparison(message: string, field: string): never {
  throw new AppError(ErrorCode.ValidationFailed, message, { issues: [{ path: ['comparison', field], message }] });
}

export function acceptedTransactions(
  node: NodeDetailDTO,
  edit: ComparisonAcceptance | undefined,
): NodeResult | undefined {
  const { result } = node;
  if (result?.comparison?.stage !== ComparisonStep.Inventory) {
    if (edit !== undefined)
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Only the transaction inventory can be edited');
    return undefined;
  }
  const proposed = result.comparison.rows;
  const rows = edit === undefined ? proposed : edit.rows;
  const selected = edit === undefined ? rows.map((_, index) => index + 1) : edit.selectedRows;
  if (
    (rows.length > 0 && selected.length === 0) ||
    new Set(selected).size !== selected.length ||
    selected.some((row) => row > rows.length)
  )
    invalidComparison('Select valid, distinct rows for this comparison', 'selectedRows');
  return { ...result, comparison: { ...result.comparison, rows }, comparisonSelection: selected };
}

function comparisonInventory(nodes: readonly Node[]) {
  const result = nodes.find((node) => node.key === ComparisonStep.Inventory && node.status === NodeStatus.Done)?.result;
  if (result?.comparison?.stage !== ComparisonStep.Inventory || result.comparisonSelection === undefined) return;
  const selected = new Set(result.comparisonSelection);
  return {
    totalRows: result.comparison.rows.length,
    gaps: result.comparison.gaps,
    transactions: result.comparison.rows
      .map((transaction, index) => ({ ...transaction, row: index + 1 }))
      .filter(({ row }) => selected.has(row)),
  };
}

export function comparisonInput(nodes: readonly Node[]) {
  const inventory = comparisonInventory(nodes);
  if (inventory === undefined) return undefined;
  const rules = nodes.find((node) => node.key === ComparisonStep.Rules)?.result?.comparison;
  return {
    ...inventory,
    ...(rules?.stage === ComparisonStep.Rules ? { rules: rules.rows } : {}),
  };
}

export function validateComparisonSubmission(
  expected: ComparisonStep | undefined,
  comparison: ComparisonSubmission | undefined,
  siblings: () => Node[],
): void {
  if (expected === undefined) {
    if (comparison !== undefined)
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Only structured comparison steps can submit comparison');
    return;
  }
  if (comparison?.stage !== expected) invalidComparison(`Submit comparison.stage ${expected}`, 'stage');
  if (comparison.stage === ComparisonStep.Inventory) return;
  const inventory = comparisonInventory(siblings());
  if (inventory === undefined)
    throw new AppError(ErrorCode.StateTransitionInvalid, 'The transaction inventory is not confirmed');
  const ids = new Set(comparison.rows.map(({ row }) => row));
  if (
    comparison.rows.length !== inventory.transactions.length ||
    inventory.transactions.some(({ row }) => !ids.has(row))
  )
    invalidComparison('Submit exactly one result per confirmed transaction row', 'rows');
  if (comparison.stage === ComparisonStep.Rules) {
    const paired = new Set(
      inventory.transactions.filter(({ oldId, newId }) => oldId !== null && newId !== null).map(({ row }) => row),
    );
    for (const { row, evidence } of comparison.rows) {
      if (paired.has(row) && new Set(evidence.map(({ side }) => side)).size !== Object.keys(ComparisonSide).length)
        invalidComparison(`Cite an old and new file location for paired transaction row ${row}`, 'rows');
    }
  }
}

export function comparisonDetail(nodes: readonly Node[]) {
  const inventory = nodes.find(
    (node) => node.key === ComparisonStep.Inventory && node.status === NodeStatus.AwaitingAcceptance,
  );
  const proposed = inventory?.result?.comparison;
  const confirmed = comparisonInventory(nodes);
  const report = latestComparisonReport(nodes)?.result?.comparison;
  const rules = nodes.find((node) => node.key === ComparisonStep.Rules)?.result?.comparison;
  const comparisonReport: ComparisonReport | undefined =
    confirmed === undefined || report?.stage !== ComparisonStep.Report
      ? undefined
      : {
          totalRows: confirmed.totalRows,
          gaps: confirmed.gaps,
          rows: confirmed.transactions.map(({ row, ...transaction }) => {
            const item = report.rows.find((item) => item.row === row);
            const rule =
              rules?.stage === ComparisonStep.Rules ? rules.rows.find((item) => item.row === row) : undefined;
            if (item === undefined || rule === undefined)
              throw new AppError(ErrorCode.StateTransitionInvalid, 'Comparison report is missing a confirmed row', {
                row,
              });
            return { ...item, transaction, rule };
          }),
        };
  return {
    ...(inventory !== undefined && proposed?.stage === ComparisonStep.Inventory
      ? { comparisonReview: { nodeId: inventory.id, submittedAttempt: inventory.attemptCount, rows: proposed.rows } }
      : {}),
    ...(comparisonReport === undefined ? {} : { comparisonReport }),
  };
}
