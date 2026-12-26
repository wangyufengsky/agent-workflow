import { TranscriptEntryKind as Kind, type TranscriptEntry } from '@aw/shared';
import { expect, it } from 'vitest';
import { fileBundles, fileDisplay } from './file-display.ts';

it('按文件名区分会话产物，目录中的扩展名不参与判断', () => {
  expect(
    [
      '报告.Md',
      'notes.txt',
      'index.htm',
      '表.csv',
      'a.json',
      'config.YML',
      '周报.docx',
      '预算.xlsx',
      '样张.PDF',
      '图.webp',
      'src/main.ts',
      'foo.md/data',
    ].map((p) => fileDisplay(p).kind),
  ).toEqual(['markdown', 'text', 'html', 'csv', 'json', 'yaml', 'docx', 'xlsx', 'pdf', 'image', 'code', 'file']);
});

it('回复下合并原生工具和脚本的产物，保留工具记录，不跨回复和用户发言合并', () => {
  const file = (seq: number): TranscriptEntry => ({
    kind: Kind.Attachment,
    seq,
    ts: seq,
    data: { path: seq + '.txt' },
  });
  const { ordered, bundles } = fileBundles([
    file(1),
    file(2),
    { kind: Kind.UserMessage, seq: 3, ts: 3, data: { text: '生成报表' } },
    file(4),
    { kind: Kind.ToolCall, seq: 5, ts: 5, data: { tool: 'write', callId: 'a', input: {} } },
    { kind: Kind.ToolResult, seq: 6, ts: 6, data: { tool: 'write', callId: 'a', status: 'completed' } },
    file(7),
    file(8),
    { kind: Kind.Text, seq: 9, ts: 9, partId: 'answer', data: { text: '另有一份说明', offset: 0 } },
    file(10),
    { kind: Kind.Text, seq: 11, ts: 11, partId: 'next', data: { text: '其他材料', offset: 0 } },
    file(12),
  ]);
  expect(ordered.map((e) => e.seq)).toEqual([1, 3, 5, 6, 9, 4, 11, 12]);
  expect([...bundles]).toEqual([
    [1, [file(1), file(2)]],
    [4, [file(4), file(7), file(8), file(10)]],
    [12, [file(12)]],
  ]);
});
