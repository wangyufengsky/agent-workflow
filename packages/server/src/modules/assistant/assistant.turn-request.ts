import { AppError, ErrorCode } from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import {
  type AssistantPrompt,
  CONTEXT_OVERFLOW_ERROR,
  type ContextCompactions,
  createMessageId,
  type OpencodeClient,
  type OpencodeError,
  type PromptInput,
} from '../opencode/index.ts';
import type { SettingsService } from '../settings/index.ts';
import type { createAssistantUsage } from './assistant.usage.ts';

export type TurnOutcome = { error: OpencodeError | undefined } | { requestError: unknown };

export type NativeTurn = {
  contextModel?: string;
  refreshExternal?: () => Promise<void>;
  nativeFallback?: { reason: string; unsent: boolean };
  compacting?: boolean;
  delegation: AbortController;
  messageId: string;
  request: AssistantPrompt | null;
  completion: Promise<void> | null;
};

type Dependencies = {
  opencode: OpencodeClient;
  compactions: ContextCompactions;
  settings: SettingsService;
  clock: Clock;
  log: Logger;
};

/** 首次发送和压缩恢复共享实际会话、角色及系统提示。显式命令只随首次请求发送。 */
export async function sendTurnRequest(
  deps: Dependencies,
  usage: Pick<ReturnType<typeof createAssistantUsage>, 'message'>,
  conversationId: string,
  turn: NativeTurn,
  { command, images = [], ...input }: Omit<PromptInput, 'messageId'>,
  complete: (outcome: TurnOutcome) => void,
) {
  const { opencode, settings, clock, log } = deps;
  const { sessionId, directory, text } = input;
  if (turn.refreshExternal) await turn.refreshExternal();
  const request = opencode.promptAssistant({
    ...input,
    ...(images.length === 0 ? {} : { images }),
    ...(command !== undefined && { command }),
    messageId: turn.messageId,
  });
  turn.request = request;
  const signal = turn.delegation.signal;
  async function followThrough(): Promise<TurnOutcome> {
    let outcome: TurnOutcome = await request.completed.catch((requestError: unknown) => ({ requestError }));
    let resumed = false;
    // 真实超窗只补发一次。续跑已产生工具结果后，新的预压缩失败仍属于原回合。
    while (
      turn.contextModel &&
      !signal.aborted &&
      settings.get('ai.contextEngine') &&
      (turn.nativeFallback || (!resumed && 'error' in outcome && outcome.error?.name === CONTEXT_OVERFLOW_ERROR))
    ) {
      const fallback = turn.nativeFallback;
      delete turn.nativeFallback;
      let restoreInput = false;
      turn.compacting = true;
      try {
        const at = { sessionId, directory, signal };
        await opencode.abort(at);
        signal.throwIfAborted();
        const native = await deps.compactions.whileIdle(
          {
            sessionId,
            directory,
            model: turn.contextModel,
            parentSignal: signal,
            owner: { kind: 'assistant', id: conversationId, taskId: null },
            trigger: 'auto',
            recovery: true,
          },
          fallback?.reason,
        );
        // 新问题可能在首次调用模型前就被原生摘要收走。保留尾段或已有工具执行时无需重发。
        restoreInput = !!fallback?.unsent && native?.retainedInput === false;
        signal.throwIfAborted();
        if (!settings.get('ai.contextEngine')) return outcome;
      } catch (err) {
        if (signal.aborted) return outcome;
        log.warn({ err, conversationId, sessionId }, 'assistant context recovery failed');
        if (err instanceof AppError && err.code === ErrorCode.OpencodeRequestFailed) {
          const name =
            'error' in outcome && outcome.error?.name === CONTEXT_OVERFLOW_ERROR
              ? CONTEXT_OVERFLOW_ERROR
              : 'ContextCompactionError';
          return { error: { name, data: { message: err.message } } };
        }
        return outcome;
      } finally {
        turn.compacting = false;
      }
      if (turn.refreshExternal) await turn.refreshExternal();
      const messageId = createMessageId(clock.now());
      usage.message(conversationId, messageId, turn.messageId);
      log.info({ conversationId, sessionId }, 'assistant context recovery continued');
      const retry = opencode.promptAssistant({
        ...input,
        messageId,
        text: restoreInput ? text : 'Continue the current request from the handoff and recent messages.',
        ...(restoreInput && images.length && { images }),
      });
      turn.request = retry;
      resumed = true;
      try {
        [, outcome] = await Promise.all([retry.accepted, retry.completed]);
      } catch (requestError) {
        outcome = { requestError };
      }
    }
    return outcome;
  }
  turn.completion = followThrough().then(complete, (requestError: unknown) => complete({ requestError }));
  await request.accepted;
}
