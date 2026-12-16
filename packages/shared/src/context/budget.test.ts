import { expect, it } from 'vitest';
import { modelInputBudget } from './budget.ts';

it('输入上限与扣除输出预留后的上下文取较小值。显式零容量不会变成无限大', () => {
  const model = { context: 262000, output: 32000 };
  expect(modelInputBudget(model)).toBe(230000);
  expect(modelInputBudget({ ...model, input: 64000 })).toBe(64000);
  expect(modelInputBudget({ ...model, input: 0 })).toBe(0);
  expect(modelInputBudget(model, 262000)).toBe(0);
  expect(modelInputBudget({ ...model, context: 0 })).toBeNull();
});
