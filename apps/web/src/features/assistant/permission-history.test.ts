import { PermissionDecision, type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { permissionHistory } from './permission-history.tsx';

function bashCall(seq: number, command: string): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.ToolCall,
    data: { tool: 'bash', callId: `call-${seq}`, input: { command } },
  };
}

function permissionEntry(seq: number, permissionId: string, permission: string, patterns: string[]): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.Permission,
    data: { permissionId, permission, patterns },
  };
}

function replyEntry(
  seq: number,
  permissionId: string,
  reply: PermissionDecision,
  automatic: boolean,
  command?: string,
): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.PermissionReply,
    data: { permissionId, reply, automatic, ...(command === undefined ? {} : { command }) },
  };
}

describe('权限历史配对与工具行归并', () => {
  it('将自动允许的 bash 权限并入对应的工具调用行', () => {
    const entries: TranscriptEntry[] = [
      bashCall(1, 'grep -n reqid src/'),
      permissionEntry(2, 'p1', 'bash', ['grep -n reqid src/']),
      replyEntry(3, 'p1', PermissionDecision.Once, true, 'grep -n reqid src/'),
    ];
    const history = permissionHistory(entries);
    expect(history.foldedPermissionSeqs.has(2)).toBe(true);
    expect(history.mergedByToolSeq.get(1)).toHaveLength(1);
    expect(history.mergedByToolSeq.get(1)?.[0]?.request.permission).toBe('bash');
  });

  it('同轮多条 bash 调用时优先按命令精确匹配归属', () => {
    const entries: TranscriptEntry[] = [
      bashCall(1, 'echo first'),
      bashCall(2, 'echo second'),
      permissionEntry(3, 'p1', 'bash', ['echo first']),
      replyEntry(4, 'p1', PermissionDecision.Once, true, 'echo first'),
    ];
    const history = permissionHistory(entries);
    expect(history.mergedByToolSeq.get(1)).toHaveLength(1);
    expect(history.mergedByToolSeq.get(2)).toBeUndefined();
  });

  it('人工审批、已拒绝、结果未知以及无前置工具的独立授权请求保持独立显示', () => {
    const entries: TranscriptEntry[] = [
      bashCall(1, 'echo manual'),
      permissionEntry(2, 'p-manual', 'bash', ['echo manual']),
      replyEntry(3, 'p-manual', PermissionDecision.Once, false, 'echo manual'),
      bashCall(4, 'rm -rf tmp'),
      permissionEntry(5, 'p-reject', 'bash', ['rm -rf tmp']),
      replyEntry(6, 'p-reject', PermissionDecision.Reject, true, 'rm -rf tmp'),
      bashCall(7, 'echo unknown'),
      permissionEntry(8, 'p-unknown', 'bash', ['echo unknown']),
      {
        seq: 9,
        ts: 9000,
        kind: TranscriptEntryKind.Text,
        partId: 't1',
        data: { text: '已复用', offset: 0 },
      },
      permissionEntry(10, 'p-standalone', 'bash', ['echo session']),
      replyEntry(11, 'p-standalone', PermissionDecision.Once, true, 'echo session'),
    ];
    const history = permissionHistory(entries);
    expect(history.foldedPermissionSeqs.size).toBe(0);
    expect(history.mergedByToolSeq.size).toBe(0);
  });
});
