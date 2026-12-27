import type { Prompts } from '@aw/builtin';
import {
  AppError,
  actAssistantBrowserOp,
  askKnowledgeOp,
  assistantBrowserActionSchema,
  assistantBrowserConfirmationSchema,
  assistantProjectStarts,
  assistantSlideInputSchema,
  assistantToolName,
  attachmentIdsSchema,
  createAssistantMemoryOp,
  createBatchOp,
  createInitiativeOp,
  createProjectOp,
  createTaskOp,
  createTaskRequestSchema,
  ErrorCode,
  functionalTestApproveRevisionOp,
  functionalTestReadOp,
  functionalTestRepairOp,
  functionalTestReportReadOp,
  functionalTestRerunOp,
  type GetAppStatusOutput,
  initGitOp,
  listDatabaseInvestigationsOp,
  MCP_ASSISTANT_PATH,
  MCP_ASSISTANT_SERVER_NAME,
  McpToolName,
  openAssistantSourceOp,
  READ_PROJECT_DESIGN_SECTION_DESCRIPTION,
  readAssistantSourceOp,
  readProjectDesignSectionInputSchema,
  recallInputSchema,
  recallOutputSchema,
  SEARCH_DESIGNS_DESCRIPTION,
  saveWorkbenchReportDraftOp,
  searchDesignsInputSchema,
  USER_SKILL_DESCRIPTION,
  type UserSkillInput,
  updateSlideOp,
  userSkillInputSchema,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { registerMcpEndpoint } from '../../core/http/mcp-endpoint.ts';
import { implement, type OperationImpl } from '../../core/operations/operations.ts';
import type { BatchesService } from '../batches/index.ts';
import type { BrowserService } from '../browser/index.ts';
import type { DatabaseInvestigations } from '../database-investigations/index.ts';
import type { DecksService } from '../decks/index.ts';
import type { DocumentProcessor } from '../document-processor/index.ts';
import type { ExcelScripts } from '../excel/index.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import type { ImageAnalysis } from '../image-analysis/index.ts';
import type { InitiativesService } from '../initiatives/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import type { Office } from '../office/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SchedulesService } from '../schedules/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { TeamService } from '../team/index.ts';
import type { WorkbenchService } from '../workbench/index.ts';
import type { WorkflowsService } from '../workflows/index.ts';
import { createAnalysisRelay } from './assistant.analyses.ts';
import { createBreakdownRelay } from './assistant.breakdowns.ts';
import { createCollaboration } from './assistant.collaboration.ts';
import { denied, jobFor } from './assistant.collaboration-scope.ts';
import { createCollaborationSources } from './assistant.collaboration-sources.ts';
import { createConfirmations } from './assistant.confirmations.ts';
import { createContextRenderer } from './assistant.context.ts';
import { delegationTools } from './assistant.delegate-tool.ts';
import { helperTools } from './assistant.helpers.ts';
import { assistantHistoryOperations } from './assistant.history-operations.ts';
import { createKnowledgeRelay, KNOWLEDGE_QUESTION_OPS } from './assistant.knowledge.ts';
import { createAssistantMemory } from './assistant.memory.ts';
import { createMemoryCandidatesService } from './assistant.memory-candidates.ts';
import { assistantMemoryOperations, proposeMemoryTool, saveConfirmedMemory } from './assistant.memory-operations.ts';
import { officeTools } from './assistant.office.ts';
import { assistantOperations, confirmedBrowserOperation } from './assistant.operations.ts';
import { relatedWorkTool } from './assistant.related-work.ts';
import { registerAssistantRoutes } from './assistant.routes.ts';
import { type AssistantServiceDeps, createAssistantService } from './assistant.service.ts';
import { SessionPeers } from './assistant.session-messages.ts';
import { createAssistantSnapshots } from './assistant.snapshots.ts';
import { createSourceHandoff } from './assistant.sources.ts';
import { completeAssistantTaskInput } from './assistant.task-input.ts';
import { createTaskRelay } from './assistant.tasks.ts';
import { sessionTimerTools, timerOperations } from './assistant.timer-api.ts';
import { createAssistantToolRegistry, operationTools } from './assistant.tools.ts';
import { createTransferOperations } from './assistant.transfers.ts';
import { createWhisperService } from './assistant.whisper.ts';
import { workbenchOperations } from './assistant.workbench.ts';
import { registerTerminalRoutes, workbenchOperations as terminalOperations } from './assistant.workbench-operations.ts';
import { workspaceActivityOperations } from './assistant.workspace-activity.ts';
import { createWorkspaceTools } from './assistant.workspace-tools.ts';

export type { AssistantService } from './assistant.service.ts';

export type AssistantModuleDeps = Omit<
  AssistantServiceDeps,
  'context' | 'memory' | 'workspaceRules' | 'cleanupDatabaseInvestigations' | 'preloadGuide' | 'historyInput'
> & {
  /** Bearer token of `/mcp/assistant`, separate from the execution MCP's (D25). */
  token: string;
  prompts: Prompts;
  functionalTests: import('../functional-tests/index.ts').FunctionalTestsService;
  inbox: import('../inbox/index.ts').InboxService;
  designs: import('../designs/index.ts').DesignsService;
  tasks: TasksService;
  projects: ProjectsService;
  roles: import('../roles/index.ts').RolesService;
  workflows: WorkflowsService;
  knowledge: KnowledgeService;
  decks: DecksService;
  workbench: Pick<WorkbenchService, 'prepareAssistantDraft' | 'saveAssistantReport'>;
  batches: BatchesService;
  schedules: SchedulesService;
  initiatives: InitiativesService;
  gitReviews: GitReviewsService;
  pruneTargets: import('../repository/index.ts').RepositoryService['pruneTargets'];
  team: TeamService;
  browser: BrowserService;
  imageAnalysis: ImageAnalysis;
  documentProcessor: DocumentProcessor;
  insights: import('../insights/index.ts').InsightsService;
  databaseInvestigations: DatabaseInvestigations;
  /** Word and Excel files: writing them, and the previews of the files cards (39 §7.2, §8.2). */
  office: Office;
  excel: ExcelScripts;
  /** Every other operation of the app; the assistant's tools are generated from them (15 §3). */
  operations: readonly OperationImpl[];
  appStatus(): Promise<GetAppStatusOutput>;
};

/** The app assistant (15): conversations, the confirmation flow and the assistant MCP. */
export function createAssistantModule(deps: AssistantModuleDeps) {
  const whisper = createWhisperService(deps);
  const context = createContextRenderer(deps);
  const memory = createAssistantMemory(deps);
  const memoryCandidates = createMemoryCandidatesService({ ...deps, memory });
  const memoryOperations = assistantMemoryOperations(memory, memoryCandidates);
  const workspaceTools = createWorkspaceTools(deps, (id): string => {
    conversations.workspaceOf(id);
    return conversations.runDirectory(id);
  });
  const conversations = createAssistantService({
    workspaceRules: workspaceTools.rules,
    preloadGuide: (c, name, bytes): string => registry.preload(c, name, bytes),
    historyInput: (name, args): Record<string, unknown> | undefined => registry.historyInput(name, args),
    ...deps,
    context,
    memory,
    cleanupDatabaseInvestigations: deps.databaseInvestigations.cleanup,
  });
  const peers = new SessionPeers(deps, conversations);
  const collaboration = createCollaboration(deps, conversations, peers);
  conversations.onBeforeRemove(collaboration.beforeRemove);
  const taskRelay = createTaskRelay({ ...deps, conversations });
  const analysisRelay = createAnalysisRelay({ ...deps, conversations });
  const breakdownRelay = createBreakdownRelay({ ...deps, conversations });
  // Work the assistant starts and later reports on: tasks (15 §6), member analyses (33 §6), initiatives' AI runs (34 §10).
  const run: typeof taskRelay.run = async (conversationId, impl, input, onCreated) => {
    if (impl.contract.id === actAssistantBrowserOp.id)
      return deps.browser.confirmAssistantAction(
        conversationId,
        assistantBrowserConfirmationSchema.parse(input).requestId,
      );
    if (impl.contract.id === saveWorkbenchReportDraftOp.id)
      return deps.workbench.saveAssistantReport(input, conversationId);
    if (impl.contract.id === updateSlideOp.id) {
      const { id, slideId, content, notes, expectedUpdatedAt } = assistantSlideInputSchema
        .extend({ expectedUpdatedAt: z.number().optional() })
        .parse(input);
      return deps.decks.updateSlide(id, slideId, { author: 'assistant', content, notes, expectedUpdatedAt });
    }
    if (impl.contract.id === createAssistantMemoryOp.id) return saveConfirmedMemory(memory, conversationId, input);
    if (analysisRelay.handles(impl)) return analysisRelay.run(conversationId, input);
    if (breakdownRelay.handles(impl)) return breakdownRelay.run(conversationId, impl, input);
    return taskRelay.run(conversationId, impl, input, onCreated);
  };
  const handoff = createSourceHandoff(deps, conversations);
  const relay = createKnowledgeRelay({ ...deps, conversations, handoff });
  const sources = createCollaborationSources(deps, conversations, relay.researching);
  const confirmations = createConfirmations({
    linkedTool: sources.linkedTool,
    delegationProgress: collaboration.progress,
    run,
    ...deps,
    conversations,
    operations: new Map(
      [...deps.operations, ...memoryOperations, collaboration.delegated, confirmedBrowserOperation].map((impl) => [
        impl.contract.id,
        impl,
      ]),
    ),
  });
  const projectStarts: readonly string[] = assistantProjectStarts.map((op) => op.id);
  function designProject(projectId: string | null): string {
    if (projectId === null)
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Project design tools require a project conversation');
    return projectId;
  }

  const registry = createAssistantToolRegistry(
    [
      ...operationTools(deps.operations, {
        dispatch: confirmations.dispatch,
        scopeInput(conversation, id, input) {
          if (!projectStarts.includes(id)) return input;
          // 只在项目字段缺省时采用会话绑定。页面与工作树都不能改写正式任务的项目或默认分支。
          const projectId = input.projectId === undefined ? conversation.projectId : input.projectId;
          const mismatch = conversation.projectId !== projectId;
          if (mismatch && jobFor(deps.db, conversation.id)) throw denied();
          if (!projectId || (conversation.projectId !== null && mismatch))
            throw new AppError(ErrorCode.ValidationFailed, 'Choose the project for this task', {
              issues: [
                {
                  path: ['projectId'],
                  message: conversation.projectId
                    ? 'Omit projectId to use the bound project, or start a conversation for the target project'
                    : 'Supply the exact project ID from projects_list',
                },
              ],
            });
          return { ...input, projectId };
        },
        deferred: new Map(KNOWLEDGE_QUESTION_OPS.map((id) => [id, relay.researching])),
        completions: new Map([
          [
            createTaskOp.id,
            (given: Record<string, unknown>) => {
              const input = completeAssistantTaskInput(given, deps.workflows);
              return {
                ...input,
                baseBranch: input.baseBranch ?? deps.projects.getRecord(input.projectId).defaultBranch,
              };
            },
          ],
          ...[createBatchOp.id, createInitiativeOp.id].map(
            (id) =>
              [
                id,
                (input: Record<string, unknown>) =>
                  input.baseBranch === undefined
                    ? { ...input, baseBranch: deps.projects.getRecord(z.string().parse(input.projectId)).defaultBranch }
                    : input,
              ] as const,
          ),
        ]),
        prechecks: new Map([
          [
            askKnowledgeOp.id,
            (id, input) => {
              const chat = conversations.get(id);
              if (chat.workspace && input.projectId !== undefined && chat.projectId !== input.projectId)
                throw new AppError(
                  ErrorCode.ValidationFailed,
                  'Use the development conversation’s bound project for knowledge questions',
                  { issues: [{ path: ['projectId'], message: 'Omit projectId or use the bound project' }] },
                );
            },
          ],
          ...[
            functionalTestRepairOp,
            functionalTestRerunOp,
            functionalTestReadOp,
            functionalTestReportReadOp,
            functionalTestApproveRevisionOp,
          ].map(
            (op) =>
              [
                op.id,
                (conversationId: string, input: Record<string, unknown>) => {
                  const projectId = conversations.get(conversationId).projectId;
                  if (projectId !== null && deps.tasks.detail(z.string().parse(input.taskId)).project.id !== projectId)
                    throw new AppError(ErrorCode.ValidationFailed, 'Start a conversation for the target project');
                },
              ] as const,
          ),
          ...projectStarts.map(
            (id) =>
              [
                id,
                async (conversationId: string, input: Record<string, unknown>) => {
                  if (id === createTaskOp.id && input.browserTest !== undefined)
                    throw new AppError(ErrorCode.ValidationFailed, 'Set the browser test scope on the task form');
                  if (id === createTaskOp.id || id === createInitiativeOp.id)
                    conversations.assertOwnAttachments(
                      conversationId,
                      attachmentIdsSchema.optional().parse(input.attachmentIds) ?? [],
                    );
                  if (id === createTaskOp.id && input.functionalTest !== undefined) {
                    const request = createTaskRequestSchema.parse(input);
                    if (request.functionalTest?.caseAttachmentIds.some((id) => !request.attachmentIds?.includes(id))) {
                      throw new AppError(ErrorCode.ValidationFailed, 'Case files must be attached to this task', {
                        issues: [
                          {
                            path: ['functionalTest', 'caseAttachmentIds'],
                            message: 'Every case file must also be in attachmentIds',
                          },
                        ],
                      });
                    }
                    await deps.tasks.checkCreateRequest(request);
                  }
                },
              ] as const,
          ),
          // A directory the user would add only to have it refused is answered at once, with its code's hint (D153).
          [createProjectOp.id, (_, input) => deps.projects.assertAddable(z.string().parse(input.repoPath))],
          [initGitOp.id, (_, input) => deps.projects.assertInitable(z.string().parse(input.repoPath))],
        ]),
      }),
      proposeMemoryTool(confirmations, deps.projects),
      ...delegationTools(conversations, confirmations, deps),
      ...peers.tools,
      relatedWorkTool(conversations),
      ...sessionTimerTools(conversations.timers),
      {
        name: assistantToolName(actAssistantBrowserOp.id),
        description:
          "Act on the active task preview or AW's built-in browser tab directly (no user pre-grant needed for the built-in browser). First call browser_open or browser_read for refs. " +
          'Supports click, type (optional submit), select (native select or ARIA combobox/listbox), press, scroll, hover, wait (text/textGone), and navigate (back/forward/reload). ' +
          'Scrolling, hovering, waiting, history navigation, filtering, viewing, same-origin links, typing (without submit) and selecting run directly. ' +
          'Submitting, sending, deleting, unrecognized buttons, keystrokes and explicit writes follow the conversation approval mode. ' +
          'If the user has taken control, let them finish. Use write only when the method and ' +
          'path are known. Never retry a blocked request on your own. The user handles credentials and verification codes.',
        input: assistantBrowserActionSchema,
        async handler(input, { conversation }) {
          const result = await deps.browser.prepareAssistantAction(
            conversation.id,
            assistantBrowserActionSchema.parse(input),
          );
          if ('output' in result) return result.output;
          return confirmations.dispatch(conversation.id, actAssistantBrowserOp.id, result.confirmation);
        },
      },
      {
        name: McpToolName.UserSkill,
        description: USER_SKILL_DESCRIPTION,
        input: userSkillInputSchema,
        handler(input: UserSkillInput, { conversation, signal }) {
          return conversations.useSkill(conversation, input, signal);
        },
      },
      {
        name: McpToolName.Recall,
        description:
          'Read a page of original tool output from a folded reference in this conversation. Continue at nextOffset.',
        input: recallInputSchema,
        handler: async (input, { conversation, signal }) =>
          recallOutputSchema.parse(await conversations.recall(conversation, recallInputSchema.parse(input), signal)),
      },
      {
        name: McpToolName.SearchDesigns,
        description: SEARCH_DESIGNS_DESCRIPTION,
        input: searchDesignsInputSchema,
        handler: (input, { conversation }) =>
          deps.designs.search(designProject(conversation.projectId), searchDesignsInputSchema.parse(input)),
      },
      {
        name: McpToolName.ReadDesignSection,
        description: READ_PROJECT_DESIGN_SECTION_DESCRIPTION,
        input: readProjectDesignSectionInputSchema,
        handler: (input, { conversation }) =>
          deps.designs.readProjectSection(
            designProject(conversation.projectId),
            readProjectDesignSectionInputSchema.parse(input),
          ),
      },
      ...helperTools({ ...deps, conversations }),
      ...officeTools({ ...deps, conversations }),
    ],
    {
      log: deps.log,
      findBySession: conversations.findBySession,
      builtin: () => deps.skills.catalog().builtin,
      recordOf: conversations.recordOf,
      toolScope: conversations.toolScope,
      acceptToolInput: conversations.acceptToolInput,
      rejectAppCall: conversations.rejectAppCall,
      executeAppCall: conversations.executeAppCall,
    },
  );
  return {
    service: conversations,
    externalTools: workspaceTools.externalTools,
    stopWhisper: whisper.stop,
    async start() {
      await Promise.all([analysisRelay.start(), breakdownRelay.start(), taskRelay.start()]);
      conversations.timers.timer.start();
      conversations.resumeOutbox();
    },
    registry,
    operations: [
      ...collaboration.operations,
      ...timerOperations(conversations.timers),
      ...workspaceTools.operations(conversations),
      ...sources.operations,
      ...workspaceActivityOperations(conversations),
      ...createTransferOperations(deps, conversations),
      implement(listDatabaseInvestigationsOp, ({ kind, id }) => {
        const projectId = kind === 'task' ? deps.tasks.projectIdOf(id) : conversations.get(id).projectId;
        if (projectId === null) return { items: [] };
        return { items: deps.databaseInvestigations.list({ owner: { kind, id }, projectId }) };
      }),
      ...memoryOperations,
      implement(readAssistantSourceOp, ({ source }) => handoff.read(source)),
      implement(openAssistantSourceOp, ({ source }) => handoff.open(source)),
      ...workbenchOperations(conversations, deps),
      ...assistantHistoryOperations(conversations),
      ...terminalOperations(conversations),
      ...assistantOperations(
        conversations,
        confirmations,
        whisper,
        createAssistantSnapshots(deps),
        deps.browser,
        deps.office,
        deps,
      ),
    ],
    register(server: FastifyInstance) {
      registerAssistantRoutes(server, conversations);
      registerTerminalRoutes(server, conversations);
      registerMcpEndpoint(server, {
        path: MCP_ASSISTANT_PATH,
        name: MCP_ASSISTANT_SERVER_NAME,
        token: deps.token,
        tools: registry,
      });
    },
  };
}

export { createBrowserActivity } from './assistant.browser-activity.ts';
