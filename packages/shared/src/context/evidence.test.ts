import { expect, it } from 'vitest';
import { restriction, statements, verifiedExcerpt } from './evidence.ts';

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

it.each([
  ['不得执行以下操作：\n（一）退款。\n（二）发布。', '（二）发布。'],
  ['Never:\n(1) cancel the order.\n(2) issue a refund.', '(2) issue a refund.'],
  ['禁止以下事项。\n（１）发件。\n（２）写库。', '（２）写库。'],
  ['不得执行：\n（1）\n退款。\n（2）\n提交。', '提交。'],
])('R1 括号列表的后项不能单独成为肯定证据（%s）', (directive, last) => {
  const source = directive + '\n另行核实。';
  expect(statements(source)).toEqual([directive, '另行核实。']);
  expect(verifiedExcerpt(source, last, 'decision', true)).toBe(false);
  expect(verifiedExcerpt(source, directive, 'constraint', true)).toBe(true);
});

it('R1 口语限制和中英文混排不能被改类，普通名词仍可单独引用', () => {
  for (const text of ['别推送。', '这次别合并。', '先别发邮件。', '不 push。', '请勿发布。']) {
    expect.soft(restriction(text), text).toBe(true);
    expect.soft(verifiedExcerpt(text, text, 'decision', true), text).toBe(false);
  }
  for (const text of ['识别版本。', '分别核实。', '别名。', '类别。', '别的分支。', '告别。']) {
    expect.soft(restriction(text), text).toBe(false);
    expect.soft(verifiedExcerpt(text, text, 'fact', true), text).toBe(true);
  }
});

it.each([
  ['禁止：\n推送分支\n合并分支', '合并分支'],
  ['请不要\n把合同\n发给其他人。', '发给其他人。'],
  ['Never send these logs\r\n  outside the team.', 'outside the team.'],
])('R1 未完的多行限制不能在换行处截成两项（%s）', (directive, tail) => {
  const fact = '已核实项目版本为 11。';
  const source = directive + '\r\n  \r\n' + fact;
  expect(statements(source)).toEqual([directive, fact]);
  expect(verifiedExcerpt(source, tail, 'decision', true)).toBe(false);
  expect(verifiedExcerpt(source, directive, 'constraint', true)).toBe(true);
  expect(verifiedExcerpt(source, fact, 'fact', true)).toBe(true);
});

it('R1 敏感行不能与前后两条未加句号的限制合成一句', () => {
  const units = ['禁止外发', 'password: sample_private', '请勿发布'];
  expect(statements(units.join('\n'))).toEqual(units);
});
