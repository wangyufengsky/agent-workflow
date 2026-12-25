import {
  AttemptKind,
  listMcpToolsOp,
  MCP_EXEC_PATH,
  MCP_SERVER_NAME,
  McpToolName,
  USER_SKILL_DESCRIPTION,
  userSkillInputSchema,
  userSkillOutputSchema,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../../core/event-bus.ts';
import { registerMcpEndpoint } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import { implement } from '../../core/operations/operations.ts';
import type { AcceptanceService } from '../acceptance/index.ts';
import type { AttachmentsService } from '../attachments/index.ts';
import type { AttemptsService } from '../attempts/index.ts';
import type { BrowserService } from '../browser/index.ts';
import type { DatabaseInvestigations } from '../database-investigations/index.ts';
import type { DebugService } from '../debug/index.ts';
import type { DecksService } from '../decks/index.ts';
import type { DesignSubmissions, DesignsService } from '../designs/index.ts';
import type { DocumentProcessor } from '../document-processor/index.ts';
import type { ExcelScripts } from '../excel/index.ts';
import type { FunctionalTestsService } from '../functional-tests/index.ts';
import type { CommitDrafts, GitReviewsService } from '../git-reviews/index.ts';
import type { ImageAnalysis } from '../image-analysis/index.ts';
import type { InitiativesService } from '../initiatives/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import type { Office } from '../office/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { TeamService } from '../team/index.ts';
import { createToolRegistry, defineMcpTool, type McpToolDefinition } from './mcp.registry.ts';
import { imageAnalysisTool } from './tools/analyze-image.tool.ts';
import { askUserTool } from './tools/ask-user.tool.ts';
import { attachmentTools } from './tools/attachment.tool.ts';
import { browserTools } from './tools/browser.tool.ts';
import { dbDescribeTool, dbListConnectionsTool, dbQueryTool } from './tools/db-tools.tool.ts';
import { functionalTestMcpTools } from './tools/functional-tests.tool.ts';
import { getNodeOutputTool } from './tools/get-node-output.tool.ts';
import { getTaskContextTool } from './tools/get-task-context.tool.ts';
import { getTaskDiffTool } from './tools/get-task-diff.tool.ts';
import { investigateDatabaseTool } from './tools/investigate-database.tool.ts';
import { readOfficeFileTool } from './tools/office-file.tool.ts';
import { processDocumentTool } from './tools/process-document.tool.ts';
import { delegationTools } from './tools/readonly-delegation.tool.ts';
import { recallTool } from './tools/recall.tool.ts';
import { reportProgressTool } from './tools/report-progress.tool.ts';
import { createSubmissionGuides } from './tools/submission-guide.tool.ts';
import { submitAnswerTool } from './tools/submit-answer.tool.ts';
import { submitBreakdownTool } from './tools/submit-breakdown.tool.ts';
import { submitCommitMessageTool } from './tools/submit-commit-message.tool.ts';
import { createDesignSubmissionTools } from './tools/submit-design.tool.ts';
import { submitFindingsTool } from './tools/submit-findings.tool.ts';
import { submitMemberAnalysisTool } from './tools/submit-member-analysis.tool.ts';
import { submitOutlineTool } from './tools/submit-outline.tool.ts';
import { submitPlanTool } from './tools/submit-plan.tool.ts';
import { submitBrowserReportTool, submitResultTool } from './tools/submit-result.tool.ts';
import { submitReviewTool } from './tools/submit-review.tool.ts';
import { submitSlideTool } from './tools/submit-slide.tool.ts';
import { taskArtifactTools } from './tools/task-artifact.tool.ts';

export type { McpToolDefinition } from './mcp.registry.ts';

export type McpModuleDeps = {
  events: EventBus;
  token: string;
  attempts: AttemptsService;
  tasks: TasksService;
  functionalTests: FunctionalTestsService;
  acceptance: AcceptanceService;
  debug: DebugService;
  knowledge: KnowledgeService;
  decks: DecksService;
  designSubmissions: DesignSubmissions;
  designs: DesignsService;
  gitReviews: GitReviewsService;
  commitDrafts: CommitDrafts;
  team: TeamService;
  initiatives: InitiativesService;
  attachments: AttachmentsService;
  imageAnalysis: ImageAnalysis;
  documentProcessor: DocumentProcessor;
  databaseInvestigations: DatabaseInvestigations;
  office: Office;
  excel: ExcelScripts;
  browser: BrowserService;
  /** Where an attempt's transcript and files live (29 §5.7). */
  filesDirOf: (attempt: { taskId: string | null; kind: AttemptKind }) => string;
  log: Logger;
};

export function createMcpModule({
  events,
  token,
  attempts,
  tasks,
  functionalTests,
  acceptance,
  debug,
  knowledge,
  decks,
  designSubmissions,
  designs,
  gitReviews,
  commitDrafts,
  team,
  initiatives,
  attachments,
  imageAnalysis,
  documentProcessor,
  databaseInvestigations,
  office,
  excel,
  browser,
  filesDirOf,
  log,
}: McpModuleDeps) {
  const guides = createSubmissionGuides(tasks, events, functionalTests.phase, designSubmissions);
  const tools: McpToolDefinition[] = [
    getTaskContextTool(tasks, debug, functionalTests),
    guides.tool,
    getNodeOutputTool(tasks),
    recallTool(attempts),
    defineMcpTool({
      name: McpToolName.UserSkill,
      description: USER_SKILL_DESCRIPTION,
      input: userSkillInputSchema,
      output: userSkillOutputSchema,
      allowedKinds: [AttemptKind.Plan, AttemptKind.Execute, AttemptKind.Review],
      handler: (input, { attempt, signal }) => attempts.useSkill(attempt.id, input, signal),
    }),
    getTaskDiffTool(tasks),
    ...delegationTools(tasks),
    ...attachmentTools(tasks, initiatives, attachments),
    processDocumentTool(documentProcessor, tasks, initiatives, attempts),
    imageAnalysisTool({ imageAnalysis, attachments, attempts, browser, tasks, initiatives }),
    readOfficeFileTool(office, knowledge, attempts),
    ...taskArtifactTools(tasks, office, attachments, excel, attempts),
    submitPlanTool(tasks),
    submitResultTool(tasks, debug, functionalTests.assertSubmission),
    ...functionalTestMcpTools(functionalTests),
    submitBrowserReportTool(tasks),
    submitReviewTool(acceptance),
    askUserTool(tasks),
    reportProgressTool(attempts, tasks, guides.reviewDraftSaved),
    dbListConnectionsTool(tasks, knowledge, designSubmissions),
    dbDescribeTool(tasks, knowledge, designSubmissions),
    dbQueryTool(tasks, knowledge),
    investigateDatabaseTool(databaseInvestigations, tasks, attempts),
    submitAnswerTool(knowledge),
    submitOutlineTool(decks),
    submitSlideTool(decks),
    ...createDesignSubmissionTools(designSubmissions, designs, tasks, knowledge),
    submitFindingsTool(gitReviews),
    submitCommitMessageTool(commitDrafts),
    submitMemberAnalysisTool(team),
    submitBreakdownTool(initiatives),
    ...browserTools({ browser, attempts, knowledge, filesDirOf, tasks }),
  ];
  const registry = createToolRegistry(
    tools,
    attempts,
    log,
    tasks.browserTestSubmit,
    guides.rejected,
    functionalTests.phase,
  );
  return {
    registry,
    operations: [implement(listMcpToolsOp, () => ({ items: registry.info() }))],
    register: (server: FastifyInstance) =>
      registerMcpEndpoint(server, { path: MCP_EXEC_PATH, name: MCP_SERVER_NAME, token, tools: registry }),
  };
}
