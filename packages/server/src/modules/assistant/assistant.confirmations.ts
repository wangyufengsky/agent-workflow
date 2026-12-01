import { randomUUID } from 'node:crypto';
import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  type AssistantConfirmationDTO,
  AssistantConfirmationEvent,
  type AssistantConfirmationResult,
  AssistantConfirmationStatus,
  assistantConfirmationMachine,
  assistantToolName,
  createTaskOp,
  ErrorCode,
  type NeedsConfirmationOutput,
  OperationRisk,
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
import { assistantOperationPolicy } from './assistant.operation-risk.ts';
import { type Confirmation, createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';
import type { TaskRelay } from './assistant.tasks.ts';

export type ConfirmationsDeps = {
  db: Db;
  unit: UnitOfWork;
  events: EventBus;
  clock: Clock;
  log: Logger;
  settings: SettingsService;
  prompts: Prompts;
  conversations: AssistantService;
  run: TaskRelay['run'];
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

  function implOf(operationId: string): OperationImpl {
    const impl = operations.get(operationId);
    // Confirmations are only created for these operations; a missing one is a removed operation.
    if (impl === undefined) throw new Error(`Confirmation for unknown operation ${operationId}`);
    return impl;
  }

  function toDto(c: Confirmation): AssistantConfirmationDTO {
    const { contract } = implOf(c.operationId);
    return { ...c, title: contract.title, risk: assistantOperationPolicy(contract, c.input).risk };
  }

  function get(id: string): Confirmation {
    const confirmation = repo.findConfirmation(id);
    if (confirmation === undefined) {
      throw new AppError(ErrorCode.AssistantConfirmationNotFound, `Confirmation ${id} not found`, { id });
    }
    return confirmation;
  }

  function publish(id: string): AssistantConfirmationDTO {
    const dto = toDto(get(id));
    deps.events.publish({ type: ServerEventType.AssistantConfirmation, data: dto });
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
      input: Record<string, unknown>,
      deferred?: (conversationId: string, output: unknown) => unknown,
    ) {
      const impl = implOf(operationId);
      const { risk, requiresGrant } = assistantOperationPolicy(impl.contract, input);
      if (!requiresGrant && (await conversations.approveOperation(conversationId, operationId, risk, input))) {
        const output = await deps.run(conversationId, impl, input);
        conversations.recordProduced(conversationId, impl.contract, output);
        return deferred ? deferred(conversationId, output) : output;
      }
      const id = randomUUID();
      repo.insertConfirmation({
        id,
        conversationId,
        operationId,
        input,
        status: AssistantConfirmationStatus.Pending,
        createdAt: clock.now(),
      });
      conversations.recordConfirmation(conversationId, id);
      log.info({ confirmationId: id, operationId, conversationId }, 'assistant confirmation requested');
      publish(id);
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
      if (alwaysAllow && assistantOperationPolicy(impl.contract, c.input).risk !== OperationRisk.Write) {
        throw new AppError(ErrorCode.ValidationFailed, `${c.operationId} cannot be always allowed`, {
          issues: [{ path: ['alwaysAllow'], message: `only write operations can be always allowed` }],
        });
      }
      resolve(c, AssistantConfirmationEvent.Confirm);
      if (alwaysAllow) {
        const allowed = settings.get('assistant.alwaysAllow');
        if (!allowed.includes(c.operationId)) settings.update({ 'assistant.alwaysAllow': [...allowed, c.operationId] });
      }
      publish(id);
      const result = await runOperation(impl, () => deps.run(c.conversationId, impl, c.input), log);
      deps.unit.transact(() => {
        repo.setConfirmationResult(id, result);
        conversations.queueMessage(
          c.conversationId,
          renderTemplate(prompts[PromptName.AssistantConfirmed], {
            tool: assistantToolName(c.operationId),
            confirmationId: id,
            result: JSON.stringify(
              !result.ok && c.operationId === createTaskOp.id && c.input.functionalTest !== undefined
                ? { ...result, retryInput: c.input }
                : result,
              null,
              2,
            ),
          }),
        );
      });
      if (result.ok) conversations.recordProduced(c.conversationId, impl.contract, result.output);
      const dto = publish(id);
      await conversations.flush(c.conversationId);
      return dto;
    },

    async cancel(id: string): Promise<AssistantConfirmationDTO> {
      const c = get(id);
      deps.unit.transact(() => {
        resolve(c, AssistantConfirmationEvent.Cancel);
        conversations.queueMessage(
          c.conversationId,
          renderTemplate(prompts[PromptName.AssistantCancelled], {
            tool: assistantToolName(c.operationId),
            confirmationId: id,
          }),
        );
      });
      const dto = publish(id);
      await conversations.flush(c.conversationId);
      return dto;
    },
  };
}
export type Confirmations = ReturnType<typeof createConfirmations>;
