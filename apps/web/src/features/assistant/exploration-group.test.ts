import { PermissionDecision, type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { classifyExplorationTool, segmentExploration } from './exploration-group.ts';

function toolCall(seq: number, tool: string, input: Record<string, unknown>): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.ToolCall,
    data: { tool, callId: `c${seq}`, input },
  };
}

function toolResult(seq: number, callSeq: number, tool: string, status: 'completed' | 'error' = 'completed') {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.ToolResult,
    data: { tool, callId: `c${callSeq}`, status, ...(status === 'error' ? { error: 'boom' } : { output: 'ok' }) },
  } as const;
}

function reasoning(seq: number, partId: string, text: string): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.Reasoning,
    partId,
    data: { text, offset: 0 },
  };
}

describe('探索过程分组', () => {
  it('仅把只读原生工具和无副作用的只读 bash 命令归为探索动作', () => {
    expect(
      classifyExplorationTool(
        toolCall(1, 'read', {}) as Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>,
      ),
    ).toBe('read');
    expect(
      classifyExplorationTool(
        toolCall(2, 'grep', {}) as Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>,
      ),
    ).toBe('search');
    expect(
      classifyExplorationTool(
        toolCall(3, 'bash', { command: 'rg reqid src/' }) as Extract<
          TranscriptEntry,
          { kind: typeof TranscriptEntryKind.ToolCall }
        >,
      ),
    ).toBe('search');
    expect(
      classifyExplorationTool(
        toolCall(4, 'bash', { command: 'git status' }) as Extract<
          TranscriptEntry,
          { kind: typeof TranscriptEntryKind.ToolCall }
        >,
      ),
    ).toBeNull();
    expect(
      classifyExplorationTool(
        toolCall(5, 'bash', { command: 'cat a.ts > b.ts' }) as Extract<
          TranscriptEntry,
          { kind: typeof TranscriptEntryKind.ToolCall }
        >,
      ),
    ).toBeNull();
    expect(
      classifyExplorationTool(
        toolCall(6, 'edit', {}) as Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>,
      ),
    ).toBeNull();
  });

  it('将连续完成的只读探查与中间思考收成一组，保留末尾思考和失败计数', () => {
    const r1 = toolResult(2, 1, 'bash', 'completed');
    const r2 = toolResult(5, 4, 'read', 'error');
    const entries: TranscriptEntry[] = [
      toolCall(1, 'bash', { command: 'grep -n reqid src/' }),
      r1,
      reasoning(3, 'think-1', '中间思考'),
      toolCall(4, 'read', { filePath: 'a.ts' }),
      r2,
      reasoning(6, 'think-2', '尾部结论思考'),
    ];
    const results = new Map([
      ['c1', r1],
      ['c4', r2],
    ]);
    const merged = new Map([
      [
        1,
        [
          {
            seq: 99,
            request: { permissionId: 'p1', permission: 'bash', patterns: ['grep'] },
            decision: { permissionId: 'p1', reply: PermissionDecision.Once, automatic: true },
          },
        ],
      ],
    ]);
    const segments = segmentExploration(entries, {
      activeTurnStart: null,
      results,
      seconds: new Map([['think-1', 62]]),
      mergedByToolSeq: merged,
      foldedPermissions: new Set(),
      foldedHistory: new Set(),
    });
    expect(segments).toHaveLength(2);
    expect(segments[0]?.kind).toBe('exploration');
    if (segments[0]?.kind === 'exploration') {
      expect(segments[0].group).toMatchObject({
        searchCount: 1,
        readCount: 1,
        thoughtCount: 1,
        thoughtSeconds: 62,
        autoAllowedCount: 1,
        failedCount: 1,
      });
    }
    expect(segments[1]?.kind).toBe('entry');
  });

  it('回复期间连续完成的读操作已归组，仍在执行的操作单独显示', () => {
    const read = toolResult(2, 1, 'read');
    const search = toolResult(4, 3, 'grep', 'error');
    const running = toolCall(5, 'read', { filePath: 'b.ts' });
    const segments = segmentExploration(
      [toolCall(1, 'read', { filePath: 'a.ts' }), read, toolCall(3, 'grep', { pattern: 'foo' }), search, running],
      {
        activeTurnStart: 0,
        results: new Map([
          ['c1', read],
          ['c3', search],
        ]),
        seconds: new Map(),
        mergedByToolSeq: new Map(),
        foldedPermissions: new Set(),
        foldedHistory: new Set(),
      },
    );
    expect(segments).toMatchObject([
      { kind: 'exploration', group: { readCount: 1, searchCount: 1, failedCount: 1 } },
      { kind: 'entry', entry: running },
    ]);
  });

  it('尚无结果的并行操作在当前轮显示进度，新一轮开始后旧记录保持折叠', () => {
    const entries: TranscriptEntry[] = [
      toolCall(1, 'read', { filePath: 'a.ts' }),
      toolCall(2, 'grep', { pattern: 'foo' }),
    ];
    const options = {
      results: new Map(),
      seconds: new Map(),
      mergedByToolSeq: new Map(),
      foldedPermissions: new Set<number>(),
      foldedHistory: new Set<number>(),
    };
    const segments = segmentExploration(entries, { ...options, activeTurnStart: 0 });
    expect(segments.every((segment) => segment.kind === 'entry')).toBe(true);
    expect(segmentExploration(entries, { ...options, activeTurnStart: 3 })).toMatchObject([{ kind: 'exploration' }]);
  });
});
