import { randomUUID } from 'node:crypto';
import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  type AssistantConfirmationDTO,
  AssistantConfirmationEvent,
  type AssistantConfirmationResult,
  AssistantConfirmationStatus,
  AssistantToolName,
  assistantConfirmationMachine,
  assistantSlideInputSchema,
  assistantToolName,
  createTaskOp,
  delegateConversationOp,
  EntityKind,
  ErrorCode,
  followUpKnowledgeOp,
  hasCodeSource,
  isSshOperation,
  type NeedsConfirmationOutput,
  OperationRisk,
  replaceRequirementsOp,
  ServerEventType,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  sshUseServerOp,
  startGitReviewOp,
  transition,
  updateSlideOp,
  upsertWorkbenchTodoOp,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { DecksService } from '../decks/index.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { createCheckoutApprovals } from './assistant.checkout-approval.ts';
import { delegationFingerprint, jobFor, reusedDelegationId, withinMode } from './assistant.collaboration-scope.ts';
import type { createCollaborationSources } from './assistant.collaboration-sources.ts';
import { type DelegatedOperationDeps, delegatedOperation, singleGrant } from './assistant.delegated-objects.ts';
import { assistantOperationPolicy } from './assistant.operation-risk.ts';
import { assertWorkDetail, assertWorkProject, operationTarget } from './assistant.operation-target.ts';
import { type Confirmation, createAssistantRepo } from './assistant.repo.ts';
import { reviewScope, scopeReview } from './assistant.review-scope.ts';
import { isBusinessCreation } from './assistant.search.ts';
import type { AssistantService } from './assistant.service.ts';
import type { TaskRelay } from './assistant.tasks.ts';

const loginRequired = new Set<ErrorCode>([
  ErrorCode.SshHostUnverified,
  ErrorCode.SshAuthenticationFailed,
  ErrorCode.CredentialLocked,
  ErrorCode.CredentialLost,
]);

const collaborationKinds = new Set<EntityKind>([EntityKind.Task, EntityKind.KnowledgeConversation, EntityKind.Deck]);
const isCreation = (impl: OperationImpl) =>
  impl.contract.produces !== undefined &&
  (collaborationKinds.has(impl.contract.produces.kind) ||
    isBusinessCreation(impl.contract.produces.kind, impl.contract.id));
function toolOf({ operationId, input }: Confirmation) {
  if (operationId !== delegateConversationOp.id) return assistantToolName(operationId);
  return input.targetProjectId ? AssistantToolName.SessionSpawn : AssistantToolName.DelegateWork;
}
export type ConfirmationsDeps = Omit<DelegatedOperationDeps, 'reviewInScope'> & {
  ssh: import('../ssh/index.ts').SshService;
  delegationProgress: (id: string, requestId: string, input?: Record<string, unknown>) => unknown;
  db: Db;
  unit: UnitOfWork;
  events: EventBus;
  clock: Clock;
  log: Logger;
  settings: SettingsService;
  pruneTargets: import('../repository/index.ts').RepositoryService['pruneTargets'];
  decks: Pick<DecksService, 'materialProject' | 'slideUpdatedAt'>;
  workbench: Pick<import('../workbench/index.ts').WorkbenchService, 'prepareAssistantDraft'>;
  gitReviews: Pick<GitReviewsService, 'get'>;
  projects: Pick<ProjectsService, 'getRepository' | 'hostingTarget'>;
  prompts: Prompts;
  conversations: AssistantService;
  tasks: Pick<import('../tasks/index.ts').TasksService, 'assertRequirementsEditable'>;
  run: TaskRelay['run'];
  linkedTool: ReturnType<typeof createCollaborationSources>['linkedTool'];
  /** Operations the assistant can call, by id. */
  operations: ReadonlyMap<string, OperationImpl>;
};

/** Runs an operation the way its REST route would; a failure is the result the model is told about. */
export async function runOperation(
  impl: OperationImpl,
  execute: () => Promise<unknown>,
  log: Logger,
): Promise<AssistantConfirmationResult> {
  try {
    const output = await execute();
    return { ok: true, output: output === undefined ? null : output };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, error: err.toInfo() };
    log.error({ err, operationId: impl.contract.id }, 'assistant operation crashed');
    return { ok: false, error: { code: ErrorCode.InternalError, message: 'Internal error' } };
  }
}

/**
 * Calls requiring manual approval wait for the user (15 §4, D27): the tool records a pending confirmation and the
 * model ends its turn; the user's decision runs the operation here and goes back to the same session as a message.
 */
export function createConfirmations(deps: ConfirmationsDeps) {
  const { clock, log, settings, prompts, conversations, operations } = deps;
  const repo = createAssistantRepo(deps.db);
  const checkouts = createCheckoutApprovals(conversations, deps.projects, deps.pruneTargets);
  // 一次确认可以在模型空闲时执行，同一会话也可能有多项确认。只认该次调用本身。
  const executing = new Set<string>();

  function implOf(operationId: string): OperationImpl {
    const impl = operations.get(operationId);
    // Confirmations are only created for these operations; a missing one is a removed operation.
    if (impl === undefined) throw new Error(`Confirmation for unknown operation ${operationId}`);
    return impl;
  }

  const objects: DelegatedOperationDeps = {
    ...deps,
    reviewInScope: (c, id) => reviewScope(deps, c)(deps.gitReviews.get(id)),
  };
  function authorize(
    origin: import('./assistant.repo.ts').Conversation,
    impl: OperationImpl,
    input: Record<string, unknown>,
  ) {
    assertWorkDetail(conversations, origin, impl.contract.id, input.id);
    if (jobFor(deps.db, origin.id))
      return delegatedOperation(objects, origin, scopeReview(deps, origin, impl, input), input);
    assertWorkProject(conversations, origin.projectId, impl.contract, input);
    // 页面保留编辑能力。助手只能新建或明确追加，旧确认恢复也要核实追加意图。
    if (impl.contract.id === saveWorkbenchNoteOp.id && input.id !== undefined && input.append !== true) {
      const message = 'Use append: true to add to an existing note. Omit id to create a new note.';
      throw new AppError(ErrorCode.ValidationFailed, message, { issues: [{ path: ['append'], message }] });
    }
    // 升级前未完成的确认卡也不能替代真实的接收会话和任务回执。
    if (
      impl.contract.id === upsertWorkbenchTodoOp.id &&
      (input.linkedConversationId !== undefined || input.linkedTaskId !== undefined)
    )
      throw new AppError(ErrorCode.ValidationFailed, 'Todo links come from accepted messages and created tasks');
    // 追问按原线程启动研究员，包含原来的命令审批档位。读取历史无需启动专员。
    if (impl.contract.id === followUpKnowledgeOp.id) {
      const thread = deps.knowledge.get(followUpKnowledgeOp.input.parse(input).id);
      if (origin.projectId && thread.project.id !== origin.projectId)
        throw new AppError(ErrorCode.McpToolNotAllowed, 'Use the original work in the target project');
      if (!withinMode(origin.permissionMode, thread.permissionMode))
        throw new AppError(
          ErrorCode.McpToolNotAllowed,
          'This knowledge thread has broader permissions. Continue in the original thread.',
        );
    }
    return { impl, input };
  }
  function policy(id: string, contract: OperationImpl['contract'], input: Record<string, unknown>) {
    if (singleGrant(contract, input) && jobFor(deps.db, id))
      return { risk: OperationRisk.Critical, requiresGrant: true };
    return assistantOperationPolicy(contract, input);
  }

  function toDto(c: Confirmation): AssistantConfirmationDTO {
    const { contract } = implOf(c.operationId);
    const { producedId, approval, ...record } = c;
    return {
      ...record,
      ...(c.operationId === updateSlideOp.id && { input: assistantSlideInputSchema.strip().parse(c.input) }),
      ...(approval && { gitTarget: approval.target }),
      title: contract.title,
      risk: policy(c.conversationId, contract, c.input).risk,
      ...(executing.has(c.id) && c.result === null && { executing: true }),
      ...(producedId !== null && { producedId }),
    };
  }

  function get(id: string): Confirmation {
    const confirmation = repo.findConfirmation(id);
    if (confirmation === undefined) {
      throw new AppError(ErrorCode.AssistantConfirmationNotFound, `Confirmation ${id} not found`, { id });
    }
    return confirmation;
  }

  function publish(record: Confirmation): AssistantConfirmationDTO {
    const dto = toDto(record);
    deps.events.publish({
      type: ServerEventType.AssistantConfirmation,
      data: isSshOperation(record.operationId) ? { id: dto.id, conversationId: dto.conversationId } : dto,
    });
    return dto;
  }

  function resolve(c: Confirmation, event: AssistantConfirmationEvent): void {
    const to = transition(assistantConfirmationMachine, c.status, event);
    repo.resolveConfirmation(c.id, c.status, to, { result: null, resolvedAt: clock.now() });
    log.info({ confirmationId: c.id, operationId: c.operationId, to }, 'assistant confirmation resolved');
  }

  return {
    list: (conversationId: string): AssistantConfirmationDTO[] => repo.listConfirmations(conversationId).map(toDto),

    async dispatch(
      conversationId: string,
      operationId: string,
      given: Record<string, unknown>,
      deferred?: (conversationId: string, output: unknown) => unknown,
      requestId?: string,
      signal?: AbortSignal,
    ) {
      const origin = conversations.recordOf(conversationId);
      const { impl, input: scoped } = authorize(origin, implOf(operationId), given);
      if (operationId === replaceRequirementsOp.id)
        deps.tasks.assertRequirementsEditable(replaceRequirementsOp.input.parse(scoped).id);
      const turn = origin.opencodeSessionId
        ? conversations.delegationSignal(conversationId, origin.opencodeSessionId)
        : undefined;
      const lifetime = turn && signal ? AbortSignal.any([turn, signal]) : (turn ?? signal);
      let input = await operationTarget(deps.db, conversations.development, deps.decks, origin, impl.contract, scoped);
      if (isSshOperation(operationId)) input = await deps.ssh.conversations.capture(conversationId, operationId, input);
      // 只记录模型提出整页替换时的目标页基准，批准时仍使用原卡上的值。
      if (operationId === updateSlideOp.id) {
        const { id, slideId } = assistantSlideInputSchema.parse(input);
        input = { ...input, expectedUpdatedAt: deps.decks.slideUpdatedAt(id, slideId) };
      }
      // 只在提出保存时选取本轮证据。批准（含重启后批准）直接使用卡上已核实的引用与原稿版本。
      if (operationId === saveWorkbenchReportDraftOp.id) {
        const draft = saveWorkbenchReportDraftOp.input.parse(input);
        input = deps.workbench.prepareAssistantDraft(draft, await conversations.reportActivity(conversationId, draft));
      }
      const { risk, requiresGrant } = policy(conversationId, impl.contract, input);
      const sourceSeq = conversations.requestSource(conversationId);
      const approval = await checkouts.capture(origin, impl.contract, input);
      const crossesCheckout =
        approval &&
        (input.checkout !== undefined || hasCodeSource(impl.contract) || operationId === startGitReviewOp.id) &&
        ((approval.target.workspaceId ?? null) !== origin.workspaceId ||
          (origin.projectId !== null && approval.target.projectId !== origin.projectId));
      lifetime?.throwIfAborted();
      const delivered = conversations.takeDelivery(conversationId, operationId, input, approval);
      const approved =
        !requiresGrant &&
        !crossesCheckout &&
        !(requestId && repo.findConfirmation(requestId)) &&
        (delivered || (await conversations.approveOperation(conversationId, operationId, risk, input)));
      lifetime?.throwIfAborted();
      const previous = requestId === undefined ? undefined : repo.findConfirmation(requestId);
      // 在最后一次等待后同时核对确认卡和委派，不能让并发重放借用另一项请求的审批或结果。
      if (requestId) {
        if (
          previous &&
          (previous.operationId !== operationId ||
            delegationFingerprint(previous.input) !== delegationFingerprint(input))
        )
          throw reusedDelegationId();
        const current = deps.delegationProgress(conversationId, requestId, input);
        if (current) return current;
      }
      if (previous && previous.status !== AssistantConfirmationStatus.Pending)
        return previous.result?.ok ? previous.result.output : { status: previous.status, confirmation_id: previous.id };
      if (!previous && approved) {
        try {
          const linked = deps.linkedTool(impl, { id: conversationId, seq: sourceSeq });
          const output = linked
            ? await checkouts.guarded(linked, conversationId, approval, true, lifetime).run(input)
            : await deps.run(conversationId, checkouts.guarded(impl, conversationId, approval, true, lifetime), input);
          delivered?.(output);
          if (!linked) conversations.recordProduced(conversationId, impl.contract, output, sourceSeq);
          if (requestId) return deps.delegationProgress(conversationId, requestId) ?? output;
          return deferred ? deferred(conversationId, output) : output;
        } catch (error) {
          // 完全访问可直接使用已保存的连接。需要用户补充凭据或核实主机时，沿用原确认卡和续跑流程。
          if (operationId !== sshUseServerOp.id || !(error instanceof AppError) || !loginRequired.has(error.code))
            throw error;
          // 自动登录失败后直接打开口令表单，避免再次提交失效的凭据。
          if (error.code === ErrorCode.SshAuthenticationFailed) input = { ...input, promptForLogin: true };
          lifetime?.throwIfAborted();
        }
      }
      const id = requestId ?? randomUUID();
      if (!previous) {
        repo.insertConfirmation({
          id,
          conversationId,
          operationId,
          input,
          ...(approval && { approval }),
          status: AssistantConfirmationStatus.Pending,
          createdAt: clock.now(),
        });
        conversations.recordConfirmation(conversationId, id, sourceSeq);
        log.info({ confirmationId: id, operationId, conversationId }, 'assistant confirmation requested');
        publish(get(id));
      }
      return {
        status: 'needs_confirmation',
        confirmation_id: id,
        instruction:
          'The user has to confirm this in the app. Tell them in one sentence what you asked for and end your turn now; the result will be sent to you as the next message.',
      } satisfies NeedsConfirmationOutput;
    },

    /**
     * Confirmed before the operation runs, so a second click cannot run it twice; the result follows. `alwaysAllow`
     * is for write risk only; critical calls cannot create a persistent grant (D27).
     */
    async confirm(id: string, alwaysAllow: boolean): Promise<AssistantConfirmationDTO> {
      const c = get(id);
      const impl = implOf(c.operationId);
      if (alwaysAllow && policy(c.conversationId, impl.contract, c.input).risk !== OperationRisk.Write) {
        throw new AppError(ErrorCode.ValidationFailed, `${c.operationId} cannot be always allowed`, {
          issues: [{ path: ['alwaysAllow'], message: `only write operations can be always allowed` }],
        });
      }
      resolve(c, AssistantConfirmationEvent.Confirm);
      executing.add(id);
      let completed: AssistantConfirmationDTO | undefined;
      try {
        const confirmed = publish(get(id));
        const remote = isSshOperation(c.operationId);
        const answer = remote ? deps.ssh.conversations.answer(c.conversationId) : undefined;
        const seq = isCreation(impl) ? conversations.requestSource(c.conversationId, c.id) : undefined;
        const onCreated = (entityId: string) => repo.linkConfirmation(id, entityId);
        const linked = deps.linkedTool(impl, { id: c.conversationId, seq, onCreated });
        const result = await runOperation(
          impl,
          () => {
            const origin = conversations.verifyOperation(c.conversationId, impl.contract);
            const { impl: authorized, input } = authorize(origin, impl, c.input);
            return linked
              ? checkouts.guarded(linked, c.conversationId, c.approval, false).run(input)
              : deps.run(
                  c.conversationId,
                  checkouts.guarded(authorized, c.conversationId, c.approval, false, answer),
                  input,
                  onCreated,
                );
          },
          log,
        );
        if (alwaysAllow && result.ok) {
          const allowed = settings.get('assistant.alwaysAllow');
          if (!allowed.includes(c.operationId))
            settings.update({ 'assistant.alwaysAllow': [...allowed, c.operationId] });
        }
        // 对话和确认记录已被删除时，仍把这次执行的真实结果交还发起人。
        if ((linked || remote) && !repo.findConversation(c.conversationId))
          return { ...confirmed, result, executing: undefined };
        deps.unit.transact(() => {
          repo.setConfirmationResult(id, result);
          if (answer?.aborted) return;
          conversations.queueMessage(
            c.conversationId,
            renderTemplate(prompts[PromptName.AssistantConfirmed], {
              tool: toolOf(c),
              confirmationId: id,
              result: JSON.stringify(
                result.ok && c.operationId === delegateConversationOp.id
                  ? { ok: true, output: deps.delegationProgress(c.conversationId, c.id) ?? result.output }
                  : !result.ok && c.operationId === createTaskOp.id && c.input.functionalTest !== undefined
                    ? { ...result, retryInput: c.input }
                    : result,
                null,
                2,
              ),
            }),
            result.ok ? id : undefined,
          );
        });
        if (result.ok && impl.contract.produces && !linked)
          conversations.recordProduced(c.conversationId, impl.contract, result.output, seq);
      } finally {
        // 结果写入也可能失败。即时更新打开的卡片，不能等下次重启才停止显示进度。
        executing.delete(id);
        const stored = repo.findConfirmation(id);
        if (stored) completed = publish(stored);
      }
      if (!completed)
        throw new AppError(ErrorCode.AssistantConfirmationNotFound, 'Confirmation no longer exists', { id });
      await conversations.flush(c.conversationId);
      return completed;
    },

    async cancel(id: string): Promise<AssistantConfirmationDTO> {
      const c = get(id);
      deps.unit.transact(() => {
        resolve(c, AssistantConfirmationEvent.Cancel);
        conversations.queueMessage(
          c.conversationId,
          renderTemplate(prompts[PromptName.AssistantCancelled], {
            tool: toolOf(c),
            confirmationId: id,
          }),
        );
      });
      const dto = publish(get(id));
      await conversations.flush(c.conversationId);
      return dto;
    },
  };
}
export type Confirmations = ReturnType<typeof createConfirmations>;
