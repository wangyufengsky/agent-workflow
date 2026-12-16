import { MCP_TOOL_PREFIX, McpToolName, SETTING_DEFAULTS } from '@aw/shared';
import { referenceText } from '@aw/shared/context';
import type { Hooks } from '@opencode-ai/plugin';
import { expect, it } from 'vitest';
import { historyBytes } from './context.ts';

type Messages = Parameters<NonNullable<Hooks['experimental.chat.messages.transform']>>[1]['messages'];
function read(id: string, path = '/repo/large.txt', loaded: string[] = [], state: Record<string, unknown> = {}) {
  const metadata = { loaded, display: { type: 'file', path } };
  return {
    info: { id, role: 'assistant', sessionID: 's', time: { completed: 1 } },
    parts: [
      {
        type: 'tool',
        tool: 'read',
        id: `p${id}`,
        messageID: id,
        sessionID: 's',
        callID: `c${id}`,
        state: {
          status: 'completed',
          input: { filePath: path },
          metadata,
          output: 'evidence'.repeat(300),
          time: { start: 0, end: 1 },
          ...state,
        },
      },
    ],
  };
}
const executionRecall = MCP_TOOL_PREFIX + McpToolName.Recall;

it('旧回执只展示可回查的普通文件引用，不改变原消息或暴露规则和附件', () => {
  function reference(row: ReturnType<typeof read>, recall?: string) {
    const part = (row as unknown as Messages[number]).parts[0];
    if (!part) throw new Error('Missing part');
    return referenceText(part, row.info.id, recall);
  }
  const file = read('a');
  const original = structuredClone(file);
  expect(reference(file)).toBeUndefined();
  expect(reference(file, executionRecall)).toBe(
    '[AW read messageId=a partId=pa path=/repo/large.txt → ' + executionRecall + ']',
  );
  expect(reference(file, 'agent-workflow-app_recall')).toContain('→ agent-workflow-app_recall]');
  expect(file).toEqual(original);
  for (const row of [
    read('b', '/repo/AGENTS.md'),
    read('c', '/repo/x', ['/repo/CLAUDE.md']),
    read('reminder', undefined, [], { output: '<system-reminder>rule' }),
    read('failed', undefined, [], { status: 'error', error: 'read failed' }),
    read('attachment', undefined, [], { attachments: [{ mime: 'image/png' }] }),
    read('pending', undefined, [], { status: 'running' }),
  ])
    expect(reference(row, executionRecall)).toBeUndefined();
});

it('内联图片按张估算，直接附件和工具截图的预算独立于 base64 长度', () => {
  const estimate = (encoded: string, tool: boolean, count = 1, output = '') => {
    const image = { type: 'file', mime: 'image/png', url: `data:image/png;base64,${encoded}` };
    const files = Array.from({ length: count }, () => image);
    const parts = tool ? read('shot', undefined, [], { attachments: files, output }).parts : files;
    return historyBytes([{ info: { role: 'user' }, parts }] as unknown as Messages);
  };
  for (const tool of [true, false]) {
    const one = estimate('AAAA', tool);
    expect(estimate('AAAA'.repeat(102400), tool)).toBe(one);
    expect(estimate('AAAA', tool, 2) - one).toBeGreaterThan(100);
  }
  expect(estimate('AAAA', true, 1, 'a'.repeat(10000)) - estimate('AAAA', true)).toBe(10000);
});

it('默认开启 AW 上下文管理', () => {
  expect(SETTING_DEFAULTS['ai.contextEngine']).toBe(true);
});
