import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  type AssistantConfirmationDTO,
  AssistantConfirmationEvent,
  type AssistantConfirmationResult,
  AssistantConfirmationStatus,
  AssistantToolName,
  assistantConfirmationMachine,
  assistantToolName,
  type ContactApproval,
  changeSessionRuleOp,
  checkCondition,
  createTaskOp,
  delegateConversationOp,
  EntityKind,
  ErrorCode,
  type NeedsConfirmationOutput,
  OperationRisk,
  proposeSessionContactOp,
  type RuleSpec,
  replySessionOp,
  ServerEventType,
  transition,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { SettingsService } from '../settings/index.ts';
import type { createCollaborationSources } from './assistant.collaboration-sources.ts';
import { intentConflict } from './assistant.dispatch.ts';
import { assistantOperationPolicy } from './assistant.operation-risk.ts';
import { type Confirmation, createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';
import { ruleReceipt } from './assistant.session-checks.ts';
import type { TaskRelay } from './assistant.tasks.ts';

const collaborationKinds = new Set<EntityKind>([EntityKind.Task, EntityKind.KnowledgeConversation, EntityKind.Deck]);
const isCreation = (impl: OperationImpl) =>
  impl.contract.produces !== undefined && collaborationKinds.has(impl.contract.produces.kind);
const toolOf = (operationId: string) =>
  operationId === delegateConversationOp.id
    ? AssistantToolName.DelegateWork
    : operationId === changeSessionRuleOp.id
      ? AssistantToolName.ManageSchedule
      : operationId === proposeSessionContactOp.id
        ? AssistantToolName.ContactSession
        : operationId === replySessionOp.id
          ? AssistantToolName.ReplySession
          : assistantToolName(operationId);
function modelOutput(operationId: string, output: unknown) {
  return operationId === changeSessionRuleOp.id ? ruleReceipt(changeSessionRuleOp.output.parse(output)) : output;
}
export type ConfirmationsDeps = {
  currentZone(): string;
  previewRule: import('./assistant.rules.ts').SessionRules['preview'];
  delegationProgress: (id: string, requestId: string, input?: Record<string, unknown>) => unknown;
  db: Db;
  unit: UnitOfWork;
  events: EventBus;
  clock: Clock;
  log: Logger;
  settings: SettingsService;
  prompts: Prompts;
  conversations: AssistantService;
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
  // 一次确认可以在模型空闲时执行，同一会话也可能有多项确认。只认该次调用本身。
  const executing = new Set<string>();

  // 用户侧保存操作的完整结果。给模型的确认消息与工具直接返回使用同一份规则字段清单。
  function modelResult(c: Confirmation, result: AssistantConfirmationResult) {
    if (c.operationId === changeSessionRuleOp.id)
      return result.ok
        ? { ok: true, output: modelOutput(c.operationId, result.output) }
        : { ok: false, error: { code: result.error.code } };
    if (result.ok && c.operationId === delegateConversationOp.id)
      return { ok: true, output: deps.delegationProgress(c.conversationId, c.id) ?? result.output };
    if (!result.ok && c.operationId === createTaskOp.id && c.input.functionalTest !== undefined)
      return { ...result, retryInput: c.input };
    return result;
  }

  function implOf(operationId: string): OperationImpl {
    const impl = operations.get(operationId);
    // Confirmations are only created for these operations; a missing one is a removed operation.
    if (impl === undefined) throw new Error(`Confirmation for unknown operation ${operationId}`);
    return impl;
  }

  function toDto(c: Confirmation): AssistantConfirmationDTO {
    const { contract } = implOf(c.operationId);
    const { producedId, ...record } = c;
    return {
      ...record,
      title: contract.title,
      risk: assistantOperationPolicy(contract, c.input).risk,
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
    deps.events.publish({ type: ServerEventType.AssistantConfirmation, data: dto });
    return dto;
  }

  function resolve(c: Confirmation, event: AssistantConfirmationEvent): void {
    const to = transition(assistantConfirmationMachine, c.status, event);
    repo.resolveConfirmation(c.id, c.status, to, { result: null, resolvedAt: clock.now(), input: c.input });
    log.info({ confirmationId: c.id, operationId: c.operationId, to }, 'assistant confirmation resolved');
  }

  return {
    list: (conversationId: string): AssistantConfirmationDTO[] => repo.listConfirmations(conversationId).map(toDto),

    async dispatch(
      conversationId: string,
      operationId: string,
      input: Record<string, unknown>,
      deferred?: (conversationId: string, output: unknown) => unknown,
      requestId?: string,
    ) {
      const impl = implOf(operationId);
      const { risk, requiresGrant } = assistantOperationPolicy(impl.contract, input);
      // 已分配的子会话直接返回当前状态；切换审批档位不会让同一调用再次申请或重跑。
      if (requestId && operationId === delegateConversationOp.id) {
        const current = deps.delegationProgress(conversationId, requestId, input);
        if (current) return current;
      }
      const sourceSeq = isCreation(impl) ? conversations.requestSource(conversationId) : undefined;
      const delivered = conversations.takeDelivery(conversationId, operationId, input);
      const approved =
        !requiresGrant &&
        !(requestId && repo.findConfirmation(requestId)) &&
        (delivered || (await conversations.approveOperation(conversationId, operationId, risk, input)));
      const previous = requestId === undefined ? undefined : repo.findConfirmation(requestId);
      if (
        previous &&
        (previous.operationId !== operationId ||
          previous.conversationId !== conversationId ||
          !isDeepStrictEqual(
            { ...previous.input, sourceSeq: null },
            { ...JSON.parse(JSON.stringify(input)), sourceSeq: null },
          ))
      )
        throw intentConflict();
      if (previous && previous.status !== AssistantConfirmationStatus.Pending)
        return previous.result?.ok
          ? modelOutput(operationId, previous.result.output)
          : { status: previous.status, confirmation_id: previous.id };
      if (!previous && approved) {
        const linked = deps.linkedTool(impl, { id: conversationId, seq: sourceSeq });
        const output = linked ? await linked.run(input) : await deps.run(conversationId, impl, input);
        delivered?.(output);
        if (!linked) conversations.recordProduced(conversationId, impl.contract, output, sourceSeq);
        if (requestId && operationId === delegateConversationOp.id)
          return deps.delegationProgress(conversationId, requestId) ?? output;
        return deferred ? deferred(conversationId, output) : modelOutput(operationId, output);
      }
      const id = requestId ?? randomUUID();
      if (!previous) {
        repo.insertConfirmation({
          id,
          conversationId,
          operationId,
          input,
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
    async confirm(
      id: string,
      alwaysAllow: boolean,
      ruleSpec?: RuleSpec,
      contact?: ContactApproval,
      expectedZone?: string,
    ): Promise<AssistantConfirmationDTO> {
      const c = get(id);
      if (contact) {
        if (c.operationId !== proposeSessionContactOp.id || c.input.grantId)
          throw new AppError(ErrorCode.ValidationFailed, 'Only an ungranted contact proposal can be edited');
        c.input = proposeSessionContactOp.input.parse({ ...c.input, approved: contact });
      }
      if (c.operationId === proposeSessionContactOp.id && !c.input.grantId && !c.input.selection && !c.input.approved)
        throw new AppError(ErrorCode.ValidationFailed, 'Select the destination before confirming');
      if (ruleSpec) {
        if (c.operationId !== changeSessionRuleOp.id || (c.input.action !== 'create' && c.input.action !== 'edit'))
          throw new AppError(ErrorCode.ValidationFailed, 'Only a rule proposal can be edited');
        c.input = changeSessionRuleOp.input.parse({ ...c.input, spec: ruleSpec });
      }
      if (c.operationId === changeSessionRuleOp.id) {
        const command = changeSessionRuleOp.input.parse(c.input);
        const resume =
          command.action === 'resume' && command.ruleId
            ? deps.previewRule(c.conversationId, command.ruleId)
            : undefined;
        if (resume && (resume.status !== 'paused' || resume.revision !== command.revision))
          throw new AppError(ErrorCode.AssistantRuleConflict, 'Review the current version of this rule');
        const spec = resume?.spec ?? command.spec;
        const calendar = spec?.frequency.kind === 'daily' || spec?.frequency.kind === 'weekly';
        // 先核对用户看见的预览。冲突时保留原提议，执行器提交前还会再次检查。
        if ((calendar || expectedZone !== undefined) && expectedZone !== deps.currentZone())
          throw new AppError(ErrorCode.AssistantRuleConflict, 'Review the new time zone before confirming');
        if (spec && checkCondition(spec.check?.kind ?? spec.local, spec.stopWhen) === 'unsupported')
          throw new AppError(ErrorCode.ValidationFailed, 'Review the check condition before confirming');
        if (expectedZone) c.input = { ...command, expectedZone };
      } else if (expectedZone !== undefined)
        throw new AppError(ErrorCode.ValidationFailed, 'Only schedule confirmations accept a time zone');
      const impl = implOf(c.operationId);
      if (alwaysAllow && assistantOperationPolicy(impl.contract, c.input).risk !== OperationRisk.Write) {
        throw new AppError(ErrorCode.ValidationFailed, `${c.operationId} cannot be always allowed`, {
          issues: [{ path: ['alwaysAllow'], message: `only write operations can be always allowed` }],
        });
      }
      resolve(c, AssistantConfirmationEvent.Confirm);
      executing.add(id);
      let completed: AssistantConfirmationDTO | undefined;
      try {
        if (alwaysAllow) {
          const allowed = settings.get('assistant.alwaysAllow');
          if (!allowed.includes(c.operationId))
            settings.update({ 'assistant.alwaysAllow': [...allowed, c.operationId] });
        }
        const confirmed = publish(get(id));
        const seq = isCreation(impl) ? conversations.requestSource(c.conversationId, c.id) : undefined;
        const onCreated = (entityId: string) => repo.linkConfirmation(id, entityId);
        const linked = deps.linkedTool(impl, { id: c.conversationId, seq, onCreated });
        const result = await runOperation(
          impl,
          () => (linked ? linked.run(c.input) : deps.run(c.conversationId, impl, c.input, onCreated)),
          log,
        );
        // 对话和确认记录已被删除时，仍把这次执行的真实结果交还发起人。
        if (linked && !repo.findConversation(c.conversationId)) return { ...confirmed, result, executing: undefined };
        deps.unit.transact(() => {
          repo.setConfirmationResult(id, result);
          conversations.queueMessage(
            c.conversationId,
            renderTemplate(prompts[PromptName.AssistantConfirmed], {
              tool: toolOf(c.operationId),
              confirmationId: id,
              result: JSON.stringify(modelResult(c, result), null, 2),
            }),
            { decisionId: c.id },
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
            tool: toolOf(c.operationId),
            confirmationId: id,
          }),
          { decisionId: c.id },
        );
      });
      const dto = publish(get(id));
      await conversations.flush(c.conversationId);
      return dto;
    },
  };
}
export type Confirmations = ReturnType<typeof createConfirmations>;
