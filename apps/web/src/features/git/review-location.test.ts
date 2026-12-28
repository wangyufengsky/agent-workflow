import type { GitReviewDTO } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { reviewSearch, reviewTarget } from './review-location.ts';

const review = (overrides: Partial<GitReviewDTO>): GitReviewDTO => ({
  id: 'r1',
  attemptId: 'a1',
  projectId: 'p1',
  target: 'commit',
  label: 'abc1234',
  from: 'parent2',
  to: 'merge',
  parent: null,
  focus: null,
  permissionMode: 'ask',
  files: [],
  status: 'succeeded',
  model: null,
  error: null,
  summary: null,
  findings: [],
  designId: null,
  designSnapshotSha: null,
  designMatch: 'missing',
  impactTruncated: false,
  uncoveredPaths: [],
  impacts: [],
  regressionChecks: [],
  createdAt: 0,
  finishedAt: null,
  ...overrides,
});

describe('审查在工作台中的位置与重新审查的对象（27 §4.2）', () => {
  it('登记工作区的历史报告单独打开，重审始终保留原登记，即使有另一棵树使用相同基准', () => {
    for (const workspaceKind of ['direct', 'isolated'] as const) {
      const saved = review({ target: 'worktree', to: null, workspaceId: 'wb', workspaceKind });
      expect(reviewSearch(saved)).toEqual({ view: 'review', review: saved.id });
      expect(reviewTarget(saved)).toEqual({ kind: 'worktree', workspaceId: 'wb' });
    }
  });

  it('工作区改动的审查在改动视图打开（它没有终点提交，只有那里能显示它的 diff）', () => {
    expect(reviewSearch(review({ target: 'worktree', to: null }))).toEqual({
      view: 'changes',
      tab: 'review',
      review: 'r1',
    });
  });

  it('合并提交的审查回到同一个父提交：打开时与重新审查时都是', () => {
    const merge = review({ target: 'commit', parent: 2 });
    expect(reviewSearch(merge)).toEqual({ view: 'commits', sha: 'merge', parent: 2, tab: 'review', review: 'r1' });
    expect(reviewTarget(merge)).toEqual({ kind: 'commit', sha: 'merge', parent: 2 });
  });

  it('分支与区间的审查在审查视图打开，按原来的对象重来', () => {
    expect(reviewSearch(review({ id: 'r9', target: 'branch', label: 'feature' }))).toEqual({
      view: 'review',
      review: 'r9',
    });
    expect(reviewTarget(review({ target: 'branch', label: 'feature' }))).toEqual({ kind: 'branch', branch: 'feature' });
    expect(reviewTarget(review({ target: 'range', from: 'a', to: 'b' }))).toEqual({
      kind: 'range',
      from: 'a',
      to: 'b',
    });
  });
});
