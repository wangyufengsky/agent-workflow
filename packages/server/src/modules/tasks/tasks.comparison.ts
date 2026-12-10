import {
  AppError,
  COMPARISON_REPLAY_STEP,
  COMPARISON_STEPS,
  type ComparisonAcceptance,
  ComparisonEvidenceType,
  type ComparisonReplay,
  type ComparisonReport,
  ComparisonSide,
  ComparisonStep,
  type ComparisonSubmission,
  ComparisonVerdict,
  ErrorCode,
  lockedChanges,
  type NodeDetailDTO,
  NodeKind,
  type NodeResult,
  NodeStatus,
  type PlanGraph,
  replayScenarioKey,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  type TransactionRow,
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
  return COMPARISON_STEPS.find((step) => step === node.key);
}

export function comparisonPlan(workflow: WorkflowDTO, replay: ComparisonReplay | null) {
  const { template } = workflow.definition;
  if (template === undefined || comparisonReportStep(workflow) === undefined) return template;
  if (replay?.source !== undefined) {
    return {
      nodes: template.nodes
        .filter(({ key }) => key === COMPARISON_REPLAY_STEP || key === ComparisonStep.Report)
        .map((node) => ({
          ...node,
          dependsOn: node.dependsOn.filter((key) => key === COMPARISON_REPLAY_STEP),
        })),
    };
  }
  if (replay !== null) return template;
  return {
    nodes: template.nodes
      .filter(({ key }) => key !== COMPARISON_REPLAY_STEP)
      .map((node) => ({
        ...node,
        dependsOn: node.dependsOn.filter((key) => key !== COMPARISON_REPLAY_STEP),
      })),
  };
}

export function assertComparisonStepsKept(workflow: WorkflowDTO, graph: PlanGraph, replay: ComparisonReplay | null) {
  const template = comparisonPlan(workflow, replay);
  if (template === undefined || comparisonReportStep(workflow) === undefined) return;
  const reserved = new Set<string>([...COMPARISON_STEPS, COMPARISON_REPLAY_STEP]);
  const changed = lockedChanges(template, graph, reserved);
  for (const { key } of graph.nodes) {
    if (reserved.has(key) && !template.nodes.some((step) => step.key === key)) changed.push(key);
  }
  if (changed.length > 0)
    throw new AppError(ErrorCode.NodeNotEditable, 'Required comparison steps cannot be changed', { nodes: changed });
}

export function replayNode(nodes: readonly Node[]) {
  return nodes.find((node) => node.key === COMPARISON_REPLAY_STEP && node.status === NodeStatus.Done);
}

export function replayResult(nodes: readonly Node[]) {
  return replayNode(nodes)?.result?.replayEvidence;
}

type Bindings = NonNullable<ComparisonAcceptance['replayBindings']>;

function bindReplayScenarios(
  replay: ComparisonReplay,
  transactions: TransactionRow[],
  selected: ReadonlySet<number>,
  explicit: Bindings,
): Bindings {
  const byScene = new Map(explicit.map(({ sceneId, row }) => [sceneId, row]));
  if (
    byScene.size !== explicit.length ||
    explicit.some(({ sceneId }) => !replay.scenarios.some((scene) => replayScenarioKey(scene) === sceneId))
  )
    invalidComparison('Use one binding per selected replay scene', 'replayBindings');
  return replay.scenarios.map((scenario) => {
    const sceneId = replayScenarioKey(scenario);
    const manual = byScene.get(sceneId);
    if (manual !== undefined) {
      if (manual !== null && !selected.has(manual))
        invalidComparison('Bind the replay scene to a selected transaction', 'replayBindings');
      return { sceneId, row: manual };
    }
    const matches = transactions.flatMap(({ oldId, newId }, index) =>
      (scenario.oldId === null || scenario.oldId === oldId) && (scenario.newId === null || scenario.newId === newId)
        ? [index + 1]
        : [],
    );
    const chosen = matches.filter((row) => selected.has(row));
    const [row] = chosen;
    if (matches.length === 0 || chosen.length > 1)
      invalidComparison(
        `Bind replay scene ${scenario.title} v${scenario.version} to one selected transaction or omit it`,
        'replayBindings',
      );
    return { sceneId, row: row ?? null };
  });
}

export function replayScenarios(replay: ComparisonReplay, nodes: readonly Node[]) {
  const bindings = replay.source?.bindings ?? confirmedInventoryResult(nodes)?.bindings;
  if (bindings === undefined)
    throw new AppError(ErrorCode.StateTransitionInvalid, 'The replay scenes are not confirmed');
  return replay.scenarios.flatMap((scenario) => {
    const id = replayScenarioKey(scenario);
    const binding = bindings.find(({ sceneId }) => sceneId === id);
    if (binding === undefined)
      throw new AppError(ErrorCode.StateTransitionInvalid, 'The replay scene is missing its confirmed binding');
    return binding.row === null ? [] : [{ ...scenario, id, row: binding.row }];
  });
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
  replay: ComparisonReplay | null,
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
  if (replay === null && (edit?.replayBindings?.length ?? 0) > 0)
    invalidComparison('This task has no replay scenes', 'replayBindings');
  const bindings =
    replay === null ? undefined : bindReplayScenarios(replay, rows, new Set(selected), edit?.replayBindings ?? []);
  return {
    ...result,
    comparison: { ...result.comparison, rows },
    comparisonSelection: selected,
    ...(bindings === undefined ? {} : { comparisonReplayBindings: bindings }),
  };
}

function confirmedInventoryResult(nodes: readonly Node[]) {
  const result = nodes.find((node) => node.key === ComparisonStep.Inventory && node.status === NodeStatus.Done)?.result;
  if (result?.comparison?.stage === ComparisonStep.Inventory && result.comparisonSelection !== undefined)
    return {
      comparison: result.comparison,
      selected: result.comparisonSelection,
      bindings: result.comparisonReplayBindings,
    };
}

function comparisonInventory(nodes: readonly Node[]) {
  const result = confirmedInventoryResult(nodes);
  if (result === undefined) return;
  const selected = new Set(result.selected);
  return {
    totalRows: result.comparison.rows.length,
    gaps: result.comparison.gaps,
    transactions: result.comparison.rows
      .map((transaction, index) => ({ ...transaction, row: index + 1 }))
      .filter(({ row }) => selected.has(row)),
  };
}

function comparisonRules(nodes: readonly Node[]) {
  const result = nodes.find((node) => node.key === ComparisonStep.Rules && node.status === NodeStatus.Done)?.result;
  if (result?.comparison?.stage === ComparisonStep.Rules) return result.comparison.rows;
}

export function comparisonInput(nodes: readonly Node[], source?: ComparisonReplay['source']) {
  if (source !== undefined) return source.input;
  const inventory = comparisonInventory(nodes);
  if (inventory === undefined) return undefined;
  const rules = comparisonRules(nodes);
  return { ...inventory, ...(rules === undefined ? {} : { rules }) };
}

export function validateComparisonSubmission(
  expected: ComparisonStep | undefined,
  comparison: ComparisonSubmission | undefined,
  siblings: () => Node[],
  replay: ComparisonReplay | null,
  supportsReplay: boolean,
): void {
  if (expected === undefined) {
    if (comparison !== undefined)
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Only structured comparison steps can submit comparison');
    return;
  }
  if (comparison?.stage !== expected) invalidComparison(`Submit comparison.stage ${expected}`, 'stage');
  if (comparison.stage === ComparisonStep.Inventory) return;
  const nodes = siblings();
  const inventory = replay?.source?.input ?? comparisonInventory(nodes);
  if (inventory === undefined)
    throw new AppError(ErrorCode.StateTransitionInvalid, 'The transaction inventory is not confirmed');
  if (
    comparison.stage === ComparisonStep.Report &&
    (replay?.source?.input.rules ?? comparisonRules(nodes)) === undefined
  )
    throw new AppError(ErrorCode.StateTransitionInvalid, 'The rules comparison is not finished');
  if (supportsReplay && comparison.stage === ComparisonStep.Report) {
    const evidence = replayResult(nodes);
    if (evidence === undefined && replay !== null)
      throw new AppError(ErrorCode.StateTransitionInvalid, 'The replay step is not finished');
    const complete = evidence?.filter(({ old, new: current }) => 'output' in old && 'output' in current);
    const measured = new Set(complete?.map(({ row }) => row));
    const incomplete = new Set(
      evidence?.filter(({ old, new: current }) => 'error' in old || 'error' in current).map(({ row }) => row),
    );
    const changed = new Set(complete?.filter(({ differences }) => differences.length > 0).map(({ row }) => row));
    for (const { row, verdict, evidenceType } of comparison.rows) {
      if (evidenceType !== ComparisonEvidenceType.Replayed) continue;
      if (!measured.has(row))
        invalidComparison('Use replayed only for a row with a completed replay on both sides', 'rows');
      if (verdict === ComparisonVerdict.Same && changed.has(row))
        invalidComparison(
          `Transaction row ${row} has replay differences and cannot be marked as replayed and same`,
          'rows',
        );
      if (verdict === ComparisonVerdict.Same && incomplete.has(row))
        invalidComparison(
          `Transaction row ${row} has incomplete replay scenarios and cannot be marked as replayed and same`,
          'rows',
        );
    }
  }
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

export function comparisonDetail(nodes: readonly Node[], replay?: ComparisonReplay | null) {
  const inventory = nodes.find(
    (node) => node.key === ComparisonStep.Inventory && node.status === NodeStatus.AwaitingAcceptance,
  );
  const proposed = inventory?.result?.comparison;
  const confirmed = replay?.source?.input ?? comparisonInventory(nodes);
  const reportNode = latestComparisonReport(nodes);
  const report = reportNode?.result?.comparison;
  const rules = replay?.source?.input.rules ?? comparisonRules(nodes);
  const archivedReplay = replayNode(nodes)?.result;
  const comparisonReport: ComparisonReport | undefined =
    confirmed === undefined || report?.stage !== ComparisonStep.Report
      ? undefined
      : {
          totalRows: confirmed.totalRows,
          gaps: confirmed.gaps,
          rows: confirmed.transactions.map(({ row, ...transaction }) => {
            const item = report.rows.find((item) => item.row === row);
            const rule = rules?.find((item) => item.row === row);
            if (item === undefined || rule === undefined)
              throw new AppError(ErrorCode.StateTransitionInvalid, 'Comparison report is missing a confirmed row', {
                row,
              });
            return { ...item, transaction, rule };
          }),
        };
  return {
    ...(inventory !== undefined && proposed?.stage === ComparisonStep.Inventory
      ? {
          comparisonReview: {
            nodeId: inventory.id,
            submittedAttempt: inventory.attemptCount,
            rows: proposed.rows,
            ...(replay === null || replay === undefined
              ? {}
              : {
                  replay: replay.scenarios.map(({ taskId, caseId, version, oldId, newId, title }) => ({
                    taskId,
                    caseId,
                    version,
                    oldId,
                    newId,
                    title,
                  })),
                }),
          },
        }
      : {}),
    ...(comparisonReport === undefined ? {} : { comparisonReport }),
    ...(archivedReplay?.replayEvidence === undefined || reportNode === undefined
      ? {}
      : {
          comparisonReplayReport: {
            nodeId: reportNode.id,
            evidence: archivedReplay.replayEvidence,
            dispositions: archivedReplay.replayDispositions ?? [],
          },
        }),
  };
}
