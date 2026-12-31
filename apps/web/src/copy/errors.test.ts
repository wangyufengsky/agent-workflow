import { ERROR_CODES, ErrorCode, OpencodeIssue } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { ERROR_COPY, errorMessage } from './errors.ts';

describe('错误文案', () => {
  it('工具归属变更时明确提示保留宿主连接', () => {
    expect(
      errorMessage({ code: ErrorCode.AssistantWorkspaceToolUnavailable, details: { issue: OpencodeIssue.Conflict } }),
    ).toContain('保留');
  });
  it('服务可用但当前目录尚未加载插件时，给出保留宿主工作的处理提示', () => {
    const code = ErrorCode.OpencodeRequestFailed;
    expect(
      errorMessage({ code, details: { operation: 'bridge.prepare', issue: OpencodeIssue.PluginMissing } }),
    ).toContain('工作结束后');
    expect(errorMessage({ code, details: { operation: 'session.prompt' } })).toBe(ERROR_COPY[code]);
  });
  it('错误码表与文案表的键一致，且文案不为空', () => {
    expect(Object.keys(ERROR_COPY).sort()).toEqual([...ERROR_CODES].sort());
    expect(Object.values(ERROR_COPY).filter((text) => text.trim() === '')).toEqual([]);
  });
});
