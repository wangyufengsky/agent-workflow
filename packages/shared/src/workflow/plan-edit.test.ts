import { describe, expect, it } from 'vitest';
import { keepsReviewSteps, TASK_CODE_REVIEW_NODE_KEY } from '../contracts/api/task-code-review.ts';
import { NodeKind } from '../enums/workflow.ts';
import { lockedChanges } from './plan-edit.ts';
import type { PlanGraph, PlanNodeSpec } from './plan-graph.ts';

const node = (key: string, dependsOn: string[] = [], extra: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key,
  title: key,
  roleKey: 'developer',
  instructions: `do ${key}`,
  dependsOn,
  ...extra,
});
const graph = (...nodes: PlanNodeSpec[]): PlanGraph => ({ nodes });

describe('lockedChanges', () => {
  const base = graph(node('a'), node('b'), node('c', ['a', 'b']));
  const locked = new Set(['a', 'c']);

  it('只改未开始的节点、调整顺序或依赖的书写顺序不算改动已开始的节点', () => {
    const next = graph(node('c', ['b', 'a']), node('a'), node('b', [], { title: 'B!' }), node('d', ['c']));
    expect(lockedChanges(base, next, locked)).toEqual([]);
  });

  it('列出被改动或删除的已开始节点', () => {
    const next = graph(node('a', [], { acceptance: { checks: [], manual: true } }), node('b'));
    expect(lockedChanges(base, next, locked)).toEqual(['a', 'c']);
  });
});

it('保留主审查与所有返工的标识、类型和次序，辅助步骤和未开始的审查说明仍可调整', () => {
  const review = node(TASK_CODE_REVIEW_NODE_KEY);
  const first = node('revise_1', [review.key], { kind: NodeKind.Revise });
  const second = node('revise_2', [first.key], { kind: NodeKind.Revise });
  const base = graph(review, first, second);
  expect(
    keepsReviewSteps(
      base,
      graph(node('prepare'), { ...review, kind: NodeKind.Normal }, first, { ...second, instructions: '核对金额' }),
    ),
  ).toBe(true);
  expect(keepsReviewSteps(base, graph(review, first))).toBe(false);
  expect(keepsReviewSteps(base, graph(review, second, first))).toBe(false);
  expect(keepsReviewSteps(base, graph(review, first, { ...second, kind: NodeKind.Normal }))).toBe(false);
  expect(keepsReviewSteps(base, graph(review, first, { ...second, key: 'another' }))).toBe(false);
});
