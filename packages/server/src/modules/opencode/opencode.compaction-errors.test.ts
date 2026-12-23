import { AppError, ErrorCode } from '@aw/shared';
import { expect, it } from 'vitest';
import { compactionReason, failureReason, summaryError } from './opencode.compaction-errors.ts';

it('兼容模型只在错误正文里提供超限代码时也能缩批，只展示模型错误字段', () => {
  const error = summaryError({
    name: 'APIError',
    data: {
      message: 'Bad Request',
      statusCode: 400,
      responseBody: JSON.stringify({
        error: { code: 'context_length_exceeded', message: '上限 16384，实际 24820' },
        request: 'PRIVATE_HISTORY',
      }),
    },
  });
  expect(error.details?.overflow).toBe(true);
  expect(error.message).toContain('HTTP 400');
  expect(error.message).toContain('上限 16384，实际 24820');
  expect(error.message).not.toContain('PRIVATE_HISTORY');
});

it.each([
  [413, 'Request Entity Too Large', true],
  [400, '输入长度超过最大限制', true],
  [400, 'The prompt exceeds the context window', true],
  [400, 'request (43404 tokens) exceeds the available context size (32768 tokens)', true],
  [400, 'The input length exceeds the maximum allowed number of tokens', true],
  [429, 'Rate limit reached for tokens per minute', false],
  [401, 'Access denied', false],
  [502, 'upstream connection reset', false],
] as const)('压缩错误分类 %i %s', (statusCode, message, overflow) => {
  expect(summaryError({ name: 'APIError', data: { statusCode, message } }).details?.overflow).toBe(overflow);
});

it('保留诊断，清除常见密钥、URL 中的凭据和后续堆栈', () => {
  const detail = compactionReason(
    'HTTP 401 https://demo:password@example.com/api?token=VALUE Bearer VALUE API Key provided: VALUE\n    at /private/path',
  );
  expect(detail).toContain('HTTP 401');
  expect(detail).toContain('example.com/api');
  expect(detail).not.toMatch(/password|VALUE|private/);
});

it.each([
  [1210, '输入长度超过模型上限'],
  [null, 'request (10241 tokens) exceeds the available context size (4096 tokens), try increasing it'],
] as const)('网关错误码为 %s 时，仍显示具体原因，不展示请求体', (code, message) => {
  const error = summaryError({
    name: 'APIError',
    data: {
      statusCode: 400,
      message: 'Bad Request',
      responseBody: JSON.stringify({
        error: { code, message },
        request: 'private-history',
      }),
    },
  });
  expect(error.details?.overflow).toBe(true);
  expect(error.message).toContain(message);
  expect(error.message).not.toContain('private-history');
});

it('OpenCode 直接抛出的结构化错误仍显示消息并脱敏', () => {
  const error = new AppError(ErrorCode.OpencodeRequestFailed, 'opencode session.summarize failed', {
    error: { name: 'UnknownError', data: { message: 'Provider offline. token=PRIVATE', request: 'PRIVATE' } },
  });
  expect(failureReason(error)).toContain('Provider offline');
  expect(failureReason(error)).not.toContain('PRIVATE');
});
