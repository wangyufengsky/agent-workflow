import { expect, it } from 'vitest';
import { statements, verifiedExcerpt } from './evidence.ts';

it('M3 普通句尾的数字不吞掉后一条已核实的事实，小数和版本仍完整', () => {
  const fact = 'Verified the early finding in bulk.txt.';
  const source = `EARLY_FINDING 12. ${fact} Cost 15.25. Build 1.2.3. Done.`;
  expect(statements(source)).toEqual(['EARLY_FINDING 12.', fact, 'Cost 15.25.', 'Build 1.2.3.', 'Done.']);
  expect(verifiedExcerpt(source, fact, 'fact', false)).toBe(true);
  expect(verifiedExcerpt(source, '25.', 'fact', false)).toBe(false);
});

it.each([
  '不得执行：\n1. 自动退款。\n12. 写入正式环境。',
  '禁止以下行为。\r\n  1. 自动退款。\r\n  12. 写入正式环境。',
  'Do not:\n1. Refund the order.\n12. Write to production.',
])('R1 编号和禁止事项不能逐项脱离限制（%s）', (directive) => {
  const source = `${directive}\n另行核实。`;
  expect(statements(source)).toEqual([directive, '另行核实。']);
  const item = directive.split('12. ')[1] ?? '';
  expect(item).not.toBe('');
  expect(verifiedExcerpt(source, item, 'fact', true)).toBe(false);
});
