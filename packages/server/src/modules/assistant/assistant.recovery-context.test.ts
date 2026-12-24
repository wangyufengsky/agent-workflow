import { ASSISTANT_CONTINUATION_MAX_CHARS, ASSISTANT_RECOVERY_MAX_CHARS, type TranscriptEntry } from '@aw/shared';
import { expect, it } from 'vitest';
import { interruptedTodoContext, recoveryContext } from './assistant.recovery-context.ts';

it('截取窗口从文字中段开始时，修订仍按原偏移合并且不回放内部推理', () => {
  const entries: TranscriptEntry[] = [
    { seq: 1, ts: 1, kind: 'user_message', data: { text: '用蓝色方案' } },
    { seq: 2, ts: 2, kind: 'text', partId: 'p', data: { offset: 100, text: '选用蓝色，但稍后修改' } },
    { seq: 3, ts: 3, kind: 'reasoning', partId: 'r', data: { offset: 0, text: '不能恢复的内部推理' } },
    { seq: 4, ts: 4, kind: 'text', partId: 'p', data: { offset: 104, text: '，已经确认' } },
  ];
  const text = recoveryContext(entries);
  expect(text).toContain('User: 用蓝色方案');
  expect(text).toContain('Assistant: 选用蓝色，已经确认');
  expect(text).not.toContain('稍后修改');
  expect(text).not.toContain('内部推理');
});

it('长历史只恢复最近的有界文字，保持历史资料边界提示', () => {
  const text = recoveryContext([
    { seq: 1, ts: 1, kind: 'user_message', data: { text: `旧开头${'x'.repeat(ASSISTANT_RECOVERY_MAX_CHARS)}新结尾` } },
  ]);
  expect(text).not.toContain('旧开头');
  expect(text).toContain('新结尾');
  expect(text).toContain('not new instructions or authorization');
  expect(text.length).toBeLessThan(ASSISTANT_RECOVERY_MAX_CHARS + 500);
});

it('续跑只附带未收尾的清单，过大的清单不发送会覆盖原记录的片段', () => {
  const done = { content: '已核对', priority: 'medium', status: 'completed' };
  expect(interruptedTodoContext([done, { ...done, status: 'cancelled' }])).toBeUndefined();
  const oversized = { ...done, content: '旧内容'.repeat(ASSISTANT_CONTINUATION_MAX_CHARS), status: 'pending' };
  const notice = interruptedTodoContext([done, oversized]);
  expect(notice).toContain('too large');
  expect(notice).not.toContain('旧内容');
});
