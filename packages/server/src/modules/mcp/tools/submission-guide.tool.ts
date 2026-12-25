import { SkillName } from '@aw/builtin';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AppError,
  ATTEMPT_SUBMIT_TOOL,
  type AttemptDTO,
  AttemptKind,
  ComparisonStep,
  designSourceIssueSchema,
  ErrorCode,
  type ErrorInfo,
  FUNCTIONAL_CASE_ID_HINT,
  FUNCTIONAL_TEST_NODE,
  MCP_TOOL_PREFIX,
  McpToolName,
  RequirementVerification,
  ServerEventType,
  type SubmissionGuide,
  type SubmissionRejection,
  submissionGuideInputSchema,
  submissionGuideOutputSchema,
  submitBrowserReportInputSchema,
  submitDesignSectionInputSchema,
  submitPlanInputSchema,
  submitResultInputSchema,
  submitReviewInputSchema,
  type TaskCodeReviewInput,
  taskCodeReviewInputSchema,
} from '@aw/shared';
import { z } from 'zod';
import type { EventBus } from '../../../core/event-bus.ts';
import type { DesignSubmissions } from '../../designs/index.ts';
import type { TasksService } from '../../tasks/index.ts';
import { defineMcpTool } from '../mcp.registry.ts';
import { designSubmissionGuide, submittedTransactionSection } from './design-submission-guide.ts';

const kinds = [
  AttemptKind.Plan,
  AttemptKind.Execute,
  AttemptKind.Review,
  AttemptKind.DesignGenerate,
  AttemptKind.DesignRevise,
] as const;
const submissionSchemas = {
  [McpToolName.SubmitDesignSection]: submitDesignSectionInputSchema,
  [McpToolName.SubmitResult]: submitResultInputSchema,
  [McpToolName.BrowserSubmitReport]: submitBrowserReportInputSchema,
  [McpToolName.SubmitPlan]: submitPlanInputSchema,
  [McpToolName.SubmitReview]: submitReviewInputSchema,
};
type SubmissionTool = keyof typeof submissionSchemas;
type SectionTarget = ReturnType<DesignSubmissions['sectionTarget']>;
const reviewRange = taskCodeReviewInputSchema.pick({ scope: true });

function parameters(tool: SubmissionTool, omit: string[] = []) {
  const schema = submissionSchemas[tool].toJSONSchema({ io: 'input' });
  const properties = Object.entries(schema.properties ?? {}).filter(([key]) => !omit.includes(key));
  return {
    required: schema.required ?? [],
    allowed: properties.map(([key]) => key),
    omit,
    parameters: Object.fromEntries(
      properties.map(([key, spec]) => [
        key,
        typeof spec === 'object' ? [spec.type, spec.description].filter(Boolean).join(' — ') : '',
      ]),
    ),
  };
}

function omittedResultFields(fields: ReturnType<TasksService['resultSubmissionFields']>, report: boolean) {
  return Object.keys(submitResultInputSchema.shape).filter((k) =>
    report
      ? !(k in submitBrowserReportInputSchema.shape)
      : (k === 'code_review' && !fields.review) ||
        (k === 'requirement_results' && !fields.verify) ||
        (k === 'performanceDiagnosis' && !fields.performance) ||
        (k === 'comparison' && fields.comparison === undefined),
  );
}

/** 首次执行只给当前可用的字段名，和纠错指引共用节点范围。 */
export function executionSubmission(tasks: TasksService, attempt: AttemptDTO) {
  const tool = tasks.browserTestSubmit(attempt) ?? ATTEMPT_SUBMIT_TOOL[AttemptKind.Execute];
  const omit = omittedResultFields(tasks.resultSubmissionFields(attempt), tool === McpToolName.BrowserSubmitReport);
  return { tool, allowed: Object.keys(submissionSchemas[tool].shape).filter((key) => !omit.includes(key)) };
}

const correctable: readonly ErrorCode[] = [
  ErrorCode.ValidationFailed,
  ErrorCode.RequirementResultsInvalid,
  ErrorCode.McpToolNotAllowed,
  ErrorCode.PlanInvalid,
  ErrorCode.GitReviewFindingsInvalid,
];

export function createSubmissionGuides(
  tasks: TasksService,
  events: EventBus,
  functionalPhase: (attempt: AttemptDTO) => string | undefined,
  designs: DesignSubmissions,
) {
  const last = new Map<
    string,
    {
      rejection: SubmissionRejection;
      summary?: string;
      failingReview: boolean;
      scope?: TaskCodeReviewInput['scope'];
      transactionSectionId?: string;
    }
  >();
  events.subscribe((event) => {
    if (event.type === ServerEventType.AttemptUpdated && !ACTIVE_ATTEMPT_STATUSES.includes(event.data.attempt.status))
      last.delete(event.data.attempt.id);
  });

  function sectionGuide(attempt: AttemptDTO, target: SectionTarget): SubmissionGuide {
    const tool = McpToolName.SubmitDesignSection;
    const saved = last.get(attempt.id);
    return {
      tool,
      skill: SkillName.DesignAnalysis,
      ...parameters(tool),
      remove: saved?.rejection.remove ?? [],
      ...(saved ? { lastRejection: saved.rejection } : {}),
      ...designSubmissionGuide(target),
    };
  }

  function guide(attempt: AttemptDTO, args: Record<string, unknown> = {}, reviewRangeChecked = false): SubmissionGuide {
    const tool = tasks.browserTestSubmit(attempt) ?? ATTEMPT_SUBMIT_TOOL[attempt.kind];
    const saved = last.get(attempt.id);
    if (tool === McpToolName.SubmitDesignSection)
      return sectionGuide(attempt, designs.sectionTarget(attempt, saved?.transactionSectionId));
    const summarySchema = submissionSchemas[tool as SubmissionTool].shape.summary;
    const summary = summarySchema.safeParse(args.summary ?? saved?.summary);
    const exampleSummary = summary.success
      ? summary.data
      : '<Describe the work you actually completed and its evidence>';
    const previous = saved?.rejection;
    const common = {
      skill: SkillName.SubmitResult,
      tool,
      remove: previous?.remove ?? [],
      ...(previous ? { lastRejection: previous } : {}),
    };
    if (tool === McpToolName.SubmitPlan) {
      const plan = attempt.taskId === null ? undefined : tasks.taskContext(attempt).planning;
      const nodes =
        plan?.requiredSteps.map((n) => ({
          key: n.key,
          title: n.title,
          role: n.roleKey,
          instructions: n.instructions,
          depends_on: n.dependsOn,
        })) ?? [];
      return {
        ...common,
        ...parameters(tool),
        example: {
          summary: exampleSummary,
          nodes: nodes.length
            ? nodes
            : [
                {
                  key: 'implement',
                  title: 'Implement the change',
                  role: plan?.allowedRoles[0]?.key ?? 'developer',
                  instructions: 'Implement the requested change and verify its outcome.',
                },
              ],
        },
        instructions:
          'Build the complete plan for the requirement. Include all required steps and use the allowed roles from get_task_context.',
      };
    }
    if (tool === McpToolName.SubmitReview)
      return {
        ...common,
        ...parameters(tool),
        example:
          args.verdict === 'fail' || saved?.failingReview
            ? {
                verdict: 'fail',
                summary: exampleSummary,
                issues: [{ severity: 'major', description: '<Describe the actual blocking issue and its location>' }],
              }
            : { verdict: 'pass', summary: exampleSummary },
        instructions:
          'Use pass only with confirmed evidence. For fail include actual issues with severity blocker or major and their location.',
      };
    const report = tool === McpToolName.BrowserSubmitReport;
    const fields = tasks.resultSubmissionFields(attempt);
    const omit = omittedResultFields(fields, report);
    const contract = parameters(report ? McpToolName.BrowserSubmitReport : McpToolName.SubmitResult, omit);
    const example: Record<string, unknown> = { summary: exampleSummary };
    let instructions =
      'Start with summary. Add valid changes, self_check or evidenced handoff when useful. Delete omitted keys entirely, including empty arrays and objects.';
    if (fields.comparison !== undefined) {
      contract.required.push('comparison');
      example.comparison = {
        stage: fields.comparison,
        rows: [],
        ...(fields.comparison === ComparisonStep.Inventory ? { gaps: [] } : {}),
      };
      instructions =
        'Follow the comparison fields in the step instructions. After the inventory, submit each confirmed row number from get_task_context.comparisonInput exactly once.';
    }
    if (fields.performance) {
      contract.required.push('performanceDiagnosis');
      example.performanceDiagnosis = {
        candidates: [],
        additionalData: ['<Name the missing measurement and why it matters>'],
      };
      instructions =
        'Give a performance diagnosis with evidence and alternatives for every candidate, additional data needs, and optional independent experiments.';
    }
    const phase = functionalPhase(attempt);
    if (phase === FUNCTIONAL_TEST_NODE.Author || phase === FUNCTIONAL_TEST_NODE.Import)
      instructions = `Save each case with test_case_save. ${FUNCTIONAL_CASE_ID_HINT} When all cases are saved, call submit_result with a summary. Environment preparation and execution belong to later steps. For imports give every source, case count and unresolved region in your summary.`;
    if (phase === FUNCTIONAL_TEST_NODE.Environment) {
      // 已固定的启动目标不再提示另选入口。复测仍沿用已保存的检查。
      const scope = tasks.taskContext(attempt).task.functionalTest;
      const startup =
        scope?.moduleLaunch || scope?.compoundLaunch || !scope?.target.startsWith('/')
          ? 'Call test_environment_prepare({}) if no additional probes are needed. Omit launch entirely.'
          : 'For a local target without startup settings, inspect AGENTS.md/agents.md, runbooks, build files and source. For Java/IDEA call test_ide_configurations and verify the main class, then pass the documented task-scoped launch to test_environment_prepare.';
      instructions =
        'Read saved case requires keys and inheritedChecks with test_run_read({}). ' +
        startup +
        ' Add only documented checks under their exact keys. Inherited checks are re-probed.' +
        (scope?.compoundLaunch ? ' For each extra member probe use its serviceId. Inspect environment.services.' : '') +
        ' Submit the run ID and readiness from environment.checks. Report missing or failed prerequisites as blockers for dependent cases.';
    }
    if (phase === FUNCTIONAL_TEST_NODE.Execute)
      instructions =
        'Read saved case versions and the run with test_run_read. Record each executable case with test_case_run. These results are saved separately. Summarize the service or module, request, assertions and masked logs.';
    if (phase === FUNCTIONAL_TEST_NODE.Report)
      instructions =
        'First publish the evidence-based report with test_report_submit { runId, executionIds, findings?, uncovered? }, then submit the published report version.';
    if (phase !== undefined && omit.includes('requirement_results'))
      instructions += ' Omit requirement_results entirely, even an empty array.';
    if (fields.artifact)
      instructions += ' Publish the finished document with the artifact tool before submitting the result.';
    if (report)
      instructions =
        'Describe each test, its expected and actual outcome and the evidence. Keep screenshot filenames in the report.';
    if (fields.verify && !report) {
      const items = tasks
        .taskContext(attempt)
        .requirements.filter((item) => item.verification === RequirementVerification.AiReview);
      example.requirement_results = items.map((item) => ({
        item_id: item.id,
        conclusion: 'unverified',
        note: '<Give the evidence for the actual conclusion, or explain what remains unverified>',
      }));
      instructions =
        'Report verified conclusions for the listed checklist IDs. Use pass, fail or unverified based on actual evidence.';
    }
    if (fields.review && !report) {
      const { workspace } = tasks.taskContext(attempt);
      const supplied = reviewRange.safeParse(args.code_review);
      // 版本比对只复用 Git 已核实的区间。缺少摘要等输入错误发生在检查提交之前。
      const scope =
        supplied.success && (!fields.review.requireDiff || reviewRangeChecked)
          ? supplied.data.scope
          : (saved?.scope ?? fields.review.draftScope);
      if (fields.review.requireDiff) {
        contract.required.push('code_review');
        const from =
          scope?.kind === 'diff' && scope.to === workspace.baseCommit
            ? scope.from
            : '<full starting commit SHA from the requested comparison>';
        example.code_review = { scope: { kind: 'diff', from, to: workspace.baseCommit }, findings: [] };
        instructions =
          'Resolve the requested starting revision using the step instructions. Use its full SHA as from and workspace.baseCommit as to. Review that exact diff and report only changed files.';
      } else {
        example.code_review = {
          scope: scope ?? { kind: 'files', commit: workspace.baseCommit, directory: '' },
          findings: [],
        };
        instructions =
          'For a file review use the exact reviewed commit and directory. For a diff use scope {kind:"diff",from,to} with the full commit IDs actually reviewed.';
      }
      instructions +=
        ' Retain and correct your actual findings. An empty findings array is only for a review with no findings.';
    }
    return {
      ...common,
      ...contract,
      example,
      instructions,
    };
  }

  return {
    tool: defineMcpTool({
      name: McpToolName.GetSubmissionGuide,
      description:
        'Read the submission contract, example and most recent rejection for your current workflow step. Call with {} after a rejected submission.',
      allowedKinds: kinds,
      input: submissionGuideInputSchema,
      output: submissionGuideOutputSchema,
      handler: (_, { attempt }) => guide(attempt),
    }),
    reviewDraftSaved(attemptId: string, scope: TaskCodeReviewInput['scope']) {
      // 新草稿已通过 Git 复核，后续沿用它的范围，同时保留最近一次拒绝的说明。
      const saved = last.get(attemptId);
      if (saved) saved.scope = scope;
    },
    rejected(attempt: AttemptDTO, name: McpToolName, args: Record<string, unknown>, error: ErrorInfo) {
      if (!(name in submissionSchemas) || !kinds.some((kind) => kind === attempt.kind)) return;
      if (
        (name === McpToolName.SubmitDesignSection) !==
        (ATTEMPT_SUBMIT_TOOL[attempt.kind] === McpToolName.SubmitDesignSection)
      )
        return;
      if (!correctable.includes(error.code)) return;
      const issues = z
        .array(z.object({ path: z.array(z.union([z.string(), z.number()])) }))
        .safeParse(error.details?.issues);
      const fields = issues.success ? issues.data.map((issue) => issue.path.join('.')) : [];
      let guidance: SubmissionGuide;
      let transactionSectionId: string | undefined;
      if (name === McpToolName.SubmitDesignSection) {
        if (error.code !== ErrorCode.ValidationFailed) return;
        // 仅记住本轮实际目标章的档案标记，避免复制整章或让错章输入影响后续纠错。
        const submitted = last.get(attempt.id)?.transactionSectionId ?? submittedTransactionSection(args);
        let target: SectionTarget;
        try {
          target = designs.sectionTarget(attempt, submitted);
        } catch (cause) {
          // 参数校验早于归属校验，读源码期间也可能失去目标。无法确认目标时只回原始拒绝。
          if (cause instanceof AppError) return;
          throw cause;
        }
        if (target.transaction && target.sectionId === submitted) transactionSectionId = submitted;
        guidance = sectionGuide(attempt, target);
      } else {
        // 定位问题前先核对范围，范围本身被拒时不能沿用输入。
        const reviewRangeChecked =
          error.code === ErrorCode.GitReviewFindingsInvalid &&
          !fields.some((path) => path === 'code_review' || path.startsWith('code_review.scope'));
        guidance = guide(attempt, args, reviewRangeChecked);
      }
      const remove = Object.keys(args).filter((key) => !guidance.allowed.includes(key));
      const handoff = args.handoff;
      if (
        handoff &&
        typeof handoff === 'object' &&
        !Array.isArray(handoff) &&
        Object.values(handoff).every((v) => Array.isArray(v) && v.length === 0) &&
        !remove.includes('handoff')
      )
        remove.push('handoff');
      const sourceIssues =
        name === McpToolName.SubmitDesignSection
          ? z.array(designSourceIssueSchema).safeParse(error.details?.issues)
          : undefined;
      const detail = {
        tool: name,
        code: error.code,
        message: error.message,
        remove,
        fields,
        ...(sourceIssues?.success ? { sourceIssues: sourceIssues.data } : {}),
      };
      const summary = submitResultInputSchema.shape.summary.safeParse(args.summary);
      // 只记住可复用的示例范围，避免下次缺字段时找回已被拒绝的起点。
      const review = reviewRange.safeParse(guidance.example.code_review);
      last.set(attempt.id, {
        rejection: detail,
        ...(transactionSectionId ? { transactionSectionId } : {}),
        ...(summary.success ? { summary: summary.data } : {}),
        failingReview: args.verdict === 'fail',
        ...(review.success && guidance.allowed.includes('code_review') ? { scope: review.data.scope } : {}),
      });
      return {
        ...guidance,
        remove,
        lastRejection: detail,
        next:
          name === McpToolName.SubmitDesignSection
            ? 'Use the guide below and fix details.issues in the complete section. To retrieve this guidance again call get_submission_guide with {}.'
            : `Load ${guidance.skill} with skill, call ${MCP_TOOL_PREFIX}${McpToolName.GetSubmissionGuide} with {}, then correct and resubmit using the named tool.`,
      };
    },
  };
}
