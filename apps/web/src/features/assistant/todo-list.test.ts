import { type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { annotateTodoChanges, parseTodosInput, todoCounts, todoSnapshots } from './todo-list.ts';

function todoCall(seq: number, todos: unknown): TranscriptEntry {
  return {
    seq,
    ts: seq * 1000,
    kind: TranscriptEntryKind.ToolCall,
    data: { tool: 'todowrite', callId: `c${seq}`, input: { todos } },
  };
}

describe('待办清单解析与变更对比', () => {
  it('校验 todowrite 输入并在结构不完整时返回 null', () => {
    expect(parseTodosInput({ todos: [{ content: '检查代码', status: 'in_progress', priority: 'high' }] })).toEqual([
      { content: '检查代码', status: 'in_progress', priority: 'high' },
    ]);
    expect(parseTodosInput({})).toBeNull();
    expect(parseTodosInput({ todos: [{ content: '缺少字段' }] })).toBeNull();
  });

  it('计算进度时排除已取消项，并在仅剩已完成/已取消项时标记完成', () => {
    expect(
      todoCounts([
        { content: 'A', status: 'completed', priority: 'high' },
        { content: 'B', status: 'in_progress', priority: 'medium' },
        { content: 'C', status: 'cancelled', priority: 'low' },
      ]),
    ).toMatchObject({
      completed: 1,
      total: 2,
      percent: 50,
      allDone: false,
      active: { content: 'B' },
    });

    expect(
      todoCounts([
        { content: 'A', status: 'completed', priority: 'high' },
        { content: 'B', status: 'cancelled', priority: 'low' },
      ]),
    ).toMatchObject({
      completed: 1,
      total: 1,
      percent: 100,
      allDone: true,
    });
  });

  it('首次清单不标变动，后续清单标记新增和刚完成项，且重复文案 key 不冲突', () => {
    const initial = [
      { content: 'A', status: 'in_progress', priority: 'high' },
      { content: 'A', status: 'pending', priority: 'low' },
    ];
    const first = annotateTodoChanges(initial);
    expect(first.addedCount).toBe(0);
    expect(first.doneCount).toBe(0);
    expect(new Set(first.items.map((item) => item.key)).size).toBe(2);

    const next = [
      { content: 'A', status: 'completed', priority: 'high' },
      { content: 'B', status: 'pending', priority: 'medium' },
    ];
    const diff = annotateTodoChanges(next, initial);
    expect(diff.addedCount).toBe(1);
    expect(diff.doneCount).toBe(1);
    expect(diff.items.map((item) => item.change)).toEqual(['done', 'added']);
  });

  it('按顺序关联连续的 todowrite 快照并跳过无效记录', () => {
    const entries: TranscriptEntry[] = [
      todoCall(1, [{ content: 'A', status: 'pending', priority: 'high' }]),
      todoCall(2, 'bad'),
      todoCall(3, [
        { content: 'A', status: 'completed', priority: 'high' },
        { content: 'B', status: 'in_progress', priority: 'medium' },
      ]),
    ];
    const snapshots = todoSnapshots(entries);
    expect(snapshots.size).toBe(2);
    expect(snapshots.get(1)?.previous).toBeUndefined();
    expect(snapshots.get(3)?.previous).toEqual([{ content: 'A', status: 'pending', priority: 'high' }]);
  });

  it('提供工具结果时跳过失败或未完成的 todowrite，不污染后续快照对比基线', () => {
    const entries: TranscriptEntry[] = [
      todoCall(1, [{ content: 'A', status: 'pending', priority: 'high' }]),
      todoCall(2, [{ content: '未保存', status: 'completed', priority: 'high' }]),
      todoCall(3, [{ content: 'A', status: 'completed', priority: 'high' }]),
    ];
    const results = new Map<string, Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>>([
      [
        'c1',
        {
          seq: 11,
          ts: 11000,
          kind: TranscriptEntryKind.ToolResult,
          data: { tool: 'todowrite', callId: 'c1', status: 'completed', output: 'ok' },
        },
      ],
      [
        'c2',
        {
          seq: 12,
          ts: 12000,
          kind: TranscriptEntryKind.ToolResult,
          data: { tool: 'todowrite', callId: 'c2', status: 'error', error: 'failed' },
        },
      ],
      [
        'c3',
        {
          seq: 13,
          ts: 13000,
          kind: TranscriptEntryKind.ToolResult,
          data: { tool: 'todowrite', callId: 'c3', status: 'completed', output: 'ok' },
        },
      ],
    ]);
    const snapshots = todoSnapshots(entries, results);
    expect(snapshots.has(2)).toBe(false);
    expect(snapshots.get(3)?.previous).toEqual([{ content: 'A', status: 'pending', priority: 'high' }]);
  });
});
