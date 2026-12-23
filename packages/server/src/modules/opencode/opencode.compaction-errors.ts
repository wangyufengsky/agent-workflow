import { AppError, ErrorCode } from '@aw/shared';
import { z } from 'zod';
import { CONTEXT_OVERFLOW_ERROR, type OpencodeError } from './opencode.events.ts';

/** 只展示提供方的单行原因。原始响应、请求体和 HTTP 头不进入交接记录。 */
export function compactionReason(message: string) {
  return (
    message
      .split(/\r?\n/, 1)[0]
      ?.replace(/\bauthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+[^\s,;"']+/gi, 'Authorization: [redacted]')
      .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
      .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@')
      .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1')
      .replace(
        /((?:authorization|api[-_ ]?key(?: provided)?|password|secret|token|cookie)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi,
        '$1[redacted]',
      )
      .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w.-]+/gi, '[redacted]')
      .slice(0, 500) ?? ''
  );
}

const providerBody = z.object({
  error: z.object({ code: z.union([z.string(), z.number()]).nullish(), message: z.string().nullish() }),
});

function providerError(body: unknown) {
  // 网关有时只返回 HTML 或纯文本。只提取标准错误，保留 OpenCode 已解析的消息。
  if (typeof body !== 'string' || !body.trimStart().startsWith('{')) return;
  try {
    return providerBody.safeParse(JSON.parse(body)).data?.error;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export function summaryError({ name, data }: OpencodeError) {
  const provider = providerError(data.responseBody);
  const message = typeof data.message === 'string' ? data.message : '';
  const status = typeof data.statusCode === 'number' ? data.statusCode : undefined;
  const reason =
    provider?.message && !message.includes(provider.message)
      ? [message, provider.message].filter(Boolean).join(' · ')
      : message;
  const overflow =
    name === CONTEXT_OVERFLOW_ERROR ||
    status === 413 ||
    provider?.code === 'context_length_exceeded' ||
    /\bcontext_length_exceeded\b|maximum context length|exceeds (?:the )?(?:available )?context (?:window|limit|size)/i.test(
      reason,
    ) ||
    /(?:input|prompt)(?: length)? (?:is )?(?:too long|exceeds (?:the )?maximum (?:allowed )?(?:number of )?tokens)/i.test(
      reason,
    ) ||
    /(?:输入|上下文)(?:长度)?(?:过长|超限|超过.{0,8}(?:限制|上限))/.test(reason);
  const description = [name, status && `HTTP ${status}`, compactionReason(reason)].filter(Boolean).join(' · ');
  return new AppError(ErrorCode.OpencodeRequestFailed, description, { overflow });
}

/** 只有交接本身失败才切换压缩方式。取消、权限与并发错误沿原路径处理。 */
export function canUseNative(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    (error.code === ErrorCode.OpencodeRequestFailed ||
      error.code === ErrorCode.AttemptContextBudget ||
      error.code === ErrorCode.AssistantModelUnavailable)
  );
}

const sdkError = z.object({ name: z.string(), data: z.record(z.string(), z.unknown()) });

/** SDK 的非 2xx 结果可能直接抛出与 message.info.error 同形的对象。 */
export function summaryFailure(error: unknown) {
  if (!(error instanceof AppError) || error.code !== ErrorCode.OpencodeRequestFailed) return error;
  const reported = sdkError.safeParse(error.details?.error);
  return reported.success ? summaryError(reported.data) : error;
}

export function failureReason(causeError: unknown) {
  const error = summaryFailure(causeError);
  if (!(error instanceof Error)) return 'Unknown compaction error';
  const cause = error instanceof AppError && error.details?.error;
  return compactionReason(typeof cause === 'string' ? `${error.message} · ${cause}` : error.message);
}
