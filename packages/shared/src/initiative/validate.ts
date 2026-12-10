import { INITIATIVE_TEMPLATE_PLACEHOLDER } from '../constants/app.ts';
import { BROWSER_TEST_WORKFLOW_KEY } from '../contracts/api/browser-cases.ts';
import type { InitiativeDraft } from '../contracts/api/initiatives.ts';
import { PERF_OPTIMIZE_WORKFLOW_KEY } from '../contracts/api/performance.ts';
import { SYSTEM_COMPARE_WORKFLOW_KEY } from '../contracts/api/tasks.ts';
import { WorkflowDeliverable, WorkflowKind } from '../enums/workflow.ts';
import { type InitiativeProblem, InitiativeProblemCode } from '../errors/initiative-problems.ts';
import { findCycles } from '../workflow/validate-plan-graph.ts';

/** 需要逐次指定运行参数的流程不能由工作包自动启动。 */
export const canRunInInitiative = (workflow: { key: string; kind: WorkflowKind }) =>
  workflow.kind !== WorkflowKind.System &&
  workflow.key !== BROWSER_TEST_WORKFLOW_KEY &&
  workflow.key !== PERF_OPTIMIZE_WORKFLOW_KEY &&
  workflow.key !== SYSTEM_COMPARE_WORKFLOW_KEY;

/** The built-in workflows that a work package can run and that commit code or documents. */
export const isDefaultInitiativeWorkflow = (workflow: {
  key: string;
  kind: WorkflowKind;
  deliverable: WorkflowDeliverable;
}) =>
  canRunInInitiative(workflow) &&
  workflow.kind === WorkflowKind.Builtin &&
  workflow.deliverable === WorkflowDeliverable.CodeChanges;

export type InitiativeDraftRules = {
  /** Whether a workflow key names a workflow a work package may run (not a system one). */
  workflowExists: (key: string) => boolean;
  /** The initiative's allowed workflows (AI breakdown); undefined: any existing one. */
  allowedWorkflows?: readonly string[];
  /** The AI's coverage table, whose work package keys must exist (34 §8.3). */
  coverage?: ReadonlyArray<{
    point: string;
    items: readonly string[];
    links?: ReadonlyArray<{ item: string; acceptance: readonly string[] }> | undefined;
  }>;
  /** A composition template: some work package must take the user's requirement (34 §15.2). */
  template?: boolean;
};

/**
 * The rules of phases and work packages (34 §8.3), shared by templates, the user's edits and (later) the AI's
 * breakdown. Lengths and counts are the schema's; this checks how the parts fit together.
 */
export function validateInitiativeDraft(draft: InitiativeDraft, rules: InitiativeDraftRules): InitiativeProblem[] {
  const problems: InitiativeProblem[] = [];
  const byKey = new Map<string, InitiativeDraft['items'][number]>();
  for (const item of draft.items) {
    if (byKey.has(item.key)) {
      problems.push({
        code: InitiativeProblemCode.DuplicateKey,
        itemKey: item.key,
        message: `Work package key ${item.key} is used twice`,
      });
    }
    byKey.set(item.key, item);
  }

  for (const item of draft.items) {
    if (item.phase > draft.phases.length) {
      problems.push({
        code: InitiativeProblemCode.PhaseOutOfRange,
        itemKey: item.key,
        message: `Phase ${item.phase} does not exist; there are ${draft.phases.length}`,
      });
    }
    if (!rules.workflowExists(item.workflow)) {
      problems.push({
        code: InitiativeProblemCode.UnknownWorkflow,
        itemKey: item.key,
        message: `Workflow ${item.workflow} does not exist`,
        details: { workflow: item.workflow },
      });
    } else if (rules.allowedWorkflows !== undefined && !rules.allowedWorkflows.includes(item.workflow)) {
      problems.push({
        code: InitiativeProblemCode.WorkflowNotAllowed,
        itemKey: item.key,
        message: `Workflow ${item.workflow} is not allowed; use one of ${rules.allowedWorkflows.join(', ')}`,
        details: { workflow: item.workflow, allowed: [...rules.allowedWorkflows] },
      });
    }
    for (const key of item.dependsOn) {
      const dependency = byKey.get(key);
      if (dependency === undefined) {
        problems.push({
          code: InitiativeProblemCode.UnknownDependency,
          itemKey: item.key,
          message: `${item.key} depends on ${key}, which does not exist`,
        });
      } else if (dependency.phase > item.phase) {
        problems.push({
          code: InitiativeProblemCode.DependencyPhase,
          itemKey: item.key,
          message: `${item.key} (phase ${item.phase}) depends on ${key} of the later phase ${dependency.phase}`,
        });
      }
    }
  }

  draft.phases.forEach((_, i) => {
    if (!draft.items.some((item) => item.phase === i + 1)) {
      problems.push({ code: InitiativeProblemCode.EmptyPhase, message: `Phase ${i + 1} has no work package` });
    }
  });

  for (const cycle of findCycles(byKey)) {
    problems.push({
      code: InitiativeProblemCode.Cycle,
      itemKey: cycle[0],
      message: `Dependency cycle ${cycle.join(' -> ')}`,
      details: { cycle },
    });
  }

  for (const item of draft.items) {
    const keys = item.acceptance.flatMap((entry) => (entry.sourceKey === undefined ? [] : [entry.sourceKey]));
    if (new Set(keys).size !== keys.length) {
      problems.push({
        code: InitiativeProblemCode.InvalidCoverageLink,
        itemKey: item.key,
        message: `Acceptance keys in ${item.key} must be unique`,
      });
    }
  }

  for (const line of rules.coverage ?? []) {
    for (const link of line.links ?? []) {
      const item = byKey.get(link.item);
      if (
        !line.items.includes(link.item) ||
        item === undefined ||
        link.acceptance.some(
          (key) => !item.acceptance.some((entry) => entry.sourceKey === key && entry.id !== undefined),
        )
      ) {
        problems.push({
          code: InitiativeProblemCode.InvalidCoverageLink,
          itemKey: link.item,
          message: `The coverage of "${line.point}" names an unknown acceptance item`,
        });
      }
    }
    for (const key of line.items) {
      if (!byKey.has(key)) {
        problems.push({
          code: InitiativeProblemCode.UnknownCoverageItem,
          itemKey: key,
          message: `The coverage of "${line.point}" names ${key}, which does not exist`,
        });
      }
    }
  }

  if (
    rules.template === true &&
    !draft.items.some((item) => item.requirement.includes(INITIATIVE_TEMPLATE_PLACEHOLDER))
  ) {
    problems.push({
      code: InitiativeProblemCode.TemplateRequirementMissing,
      message: `No work package's requirement contains ${INITIATIVE_TEMPLATE_PLACEHOLDER}`,
    });
  }
  return problems;
}

/**
 * A template's work packages for one requirement: every placeholder replaced by it (34 §15.2), literally — a
 * replacement string would read `$&` and the like in the user's text as patterns.
 */
export const renderTemplateRequirement = (requirement: string, userRequirement: string): string =>
  requirement.replaceAll(INITIATIVE_TEMPLATE_PLACEHOLDER, () => userRequirement);
