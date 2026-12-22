import { type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { extractConversationTurns, formatTurnTime, tickWidthFor, toPreviewText } from './turn-minimap.ts';

const userEntry = (
  seq: number,
  text: string,
  ts = 1_700_000_000_000,
  attachments?: { id: string; name: string }[],
): TranscriptEntry => ({
  seq,
  ts,
  kind: TranscriptEntryKind.UserMessage,
  data: { text, ...(attachments ? { attachments } : {}) },
});

const textEntry = (seq: number, partId: string, text: string, ts = 1_700_000_005_000): TranscriptEntry => ({
  seq,
  ts,
  partId,
  kind: TranscriptEntryKind.Text,
  data: { text, offset: 0 },
});

const reasoningEntry = (seq: number, partId: string, text: string): TranscriptEntry => ({
  seq,
  ts: 1_700_000_002_000,
  partId,
  kind: TranscriptEntryKind.Reasoning,
  data: { text, offset: 0 },
});

describe('toPreviewText', () => {
  it('strips markdown formatting, links, code fences, and collapses whitespace', () => {
    const raw = [
      '## **标题**',
      '- 第一条 [文档](https://example.com) 和 `inlineCode`',
      '```ts',
      'const value = 42;',
      '```',
      '> 引用内容',
    ].join('\n');
    expect(toPreviewText(raw)).toBe('标题 第一条 文档 和 inlineCode const value = 42; 引用内容');
  });

  it('truncates long strings cleanly with ellipsis', () => {
    const out = toPreviewText('a'.repeat(50), 20);
    expect(out).toBe(`${'a'.repeat(20)}…`);
  });
});

describe('extractConversationTurns', () => {
  it('groups user messages with subsequent assistant text replies while ignoring reasoning', () => {
    const entries: TranscriptEntry[] = [
      userEntry(1, '帮我看看这个接口为什么报错', 1_700_000_000_000),
      reasoningEntry(2, 'r1', '内部思考不应进入摘要'),
      textEntry(3, 'p1', '先查一下日志。'),
      textEntry(4, 'p2', '**根因**是超时配置过短。'),
      userEntry(5, '', 1_700_000_060_000, [{ id: 'a1', name: 'error.png' }]),
    ];

    const turns = extractConversationTurns(entries);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toEqual({
      index: 1,
      seq: 1,
      messageKey: '1',
      ts: 1_700_000_000_000,
      prompt: '帮我看看这个接口为什么报错',
      reply: '先查一下日志。 根因是超时配置过短。',
    });
    expect(turns[1]).toEqual({
      index: 2,
      seq: 5,
      messageKey: '5',
      ts: 1_700_000_060_000,
      prompt: '附件：error.png',
      reply: '',
    });
  });

  it('ignores orphan assistant entries before the first user message', () => {
    const entries: TranscriptEntry[] = [
      textEntry(1, 'p0', '开场白'),
      userEntry(2, '你好'),
      textEntry(3, 'p1', '你好！'),
    ];
    const turns = extractConversationTurns(entries);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.prompt).toBe('你好');
    expect(turns[0]?.reply).toBe('你好！');
  });
});

describe('tickWidthFor', () => {
  it('highlights active tick when resting and creates a wave curve around hovered tick', () => {
    expect(tickWidthFor(2, 2, null)).toBe(20);
    expect(tickWidthFor(1, 2, null)).toBe(10);

    // Wave centered at index 3
    expect(tickWidthFor(3, 0, 3)).toBe(24);
    expect(tickWidthFor(2, 0, 3)).toBe(17);
    expect(tickWidthFor(4, 0, 3)).toBe(17);
    expect(tickWidthFor(1, 0, 3)).toBe(13);
    expect(tickWidthFor(6, 0, 3)).toBe(10);
    expect(tickWidthFor(8, 0, 3)).toBe(8);
    // Active tick keeps a visible minimum even when far from hover
    expect(tickWidthFor(0, 0, 5)).toBe(16);
  });
});

describe('formatTurnTime', () => {
  it('shows HH:mm on the same day and MM/DD HH:mm on earlier days', () => {
    const base = new Date(2026, 11, 22, 16, 30, 0).getTime();
    const sameDay = new Date(2026, 11, 22, 9, 5, 0).getTime();
    const prevDay = new Date(2026, 11, 21, 21, 15, 0).getTime();

    expect(formatTurnTime(sameDay, base)).toBe('09:05');
    expect(formatTurnTime(prevDay, base)).toBe('12/21 21:15');
    expect(formatTurnTime(0, base)).toBe('');
  });
});
