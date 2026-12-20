import {
  AcceptanceCheckKind,
  ASSISTANT_MEMORY_MAX_CHARS,
  AttemptStatus,
  FindingCategory,
  FindingSeverity,
  GitFindingStatus,
  type GitReviewDTO,
  GitReviewTarget,
  IssueSeverity,
  MemoryCandidateSourceKind,
  NodeStatus,
  type TaskDetailDTO,
} from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { extractGitReviewMemoryCandidates, extractTaskMemoryCandidates } from './assistant.memory-candidates.ts';

describe('zero-AI memory candidate extraction', () => {
  it('extracts prioritized review issues, retry lessons, and diff scope boundaries from a task', () => {
    const task = {
      id: 'task-1',
      key: 'T-1',
      title: '修复订单金额精度',
      nodes: [
        {
          id: 'n1',
          key: 'fix',
          title: '修复计算逻辑',
          status: NodeStatus.Done,
          attemptCount: 2,
          resultSummary: '统一改为使用整数分计算并保留两位小数，避免浮点误差',
        },
      ],
      result: {
        summary: '完成修复',
        filesChanged: 1,
        insertions: 10,
        deletions: 4,
        files: [],
        nodeSummaries: [],
        assumptions: [],
        checks: [
          {
            nodeKey: 'fix',
            nodeTitle: '修复计算逻辑',
            kind: AcceptanceCheckKind.AiReview,
            passed: true,
            command: null,
            skipped: false,
            evidence: {
              kind: AcceptanceCheckKind.AiReview,
              focus: null,
              passed: true,
              output: 'ok',
              attemptId: 'att-1',
              issues: [
                { severity: IssueSeverity.Minor, path: 'src/a.ts', description: '建议补充边界注释说明舍入规则' },
                {
                  severity: IssueSeverity.Blocker,
                  path: 'src/order.ts',
                  description: '金额比较禁止直接使用浮点数相等判断',
                },
                {
                  severity: IssueSeverity.Blocker,
                  path: 'src/order.ts',
                  description: '金额比较禁止直接使用浮点数相等判断',
                },
              ],
            },
          },
          {
            nodeKey: 'fix',
            nodeTitle: '修复计算逻辑',
            kind: AcceptanceCheckKind.DiffScope,
            passed: false,
            command: null,
            skipped: false,
            evidence: {
              kind: AcceptanceCheckKind.DiffScope,
              passed: false,
              outside: ['docs/unrelated.md'],
              output: 'outside',
              unrunnable: null,
              skipped: false,
            },
          },
        ],
      },
    } as unknown as TaskDetailDTO;

    const extracted = extractTaskMemoryCandidates(task);
    expect(extracted).toHaveLength(4);
    expect(extracted[0]).toEqual({
      sourceKind: MemoryCandidateSourceKind.TaskReview,
      content: '[评审关注·src/order.ts] 金额比较禁止直接使用浮点数相等判断',
    });
    expect(extracted[1]?.content).toContain('建议补充边界注释说明舍入规则');
    expect(extracted[2]).toEqual({
      sourceKind: MemoryCandidateSourceKind.TaskRetry,
      content: '[重试经验·修复计算逻辑] 统一改为使用整数分计算并保留两位小数，避免浮点误差',
    });
    expect(extracted[3]?.content).toContain('docs/unrelated.md');
  });

  it('extracts blocker and major findings from completed git reviews and skips dismissed/minor items', () => {
    const longSuggestion = '请使用统一事务封装写入多个关联表，避免部分成功状态残留。'.repeat(20);
    const review = {
      id: 'rev-1',
      projectId: 'proj-1',
      target: GitReviewTarget.Branch,
      label: 'feat/pay',
      status: AttemptStatus.Succeeded,
      findings: [
        {
          id: 'f1',
          severity: FindingSeverity.Minor,
          category: FindingCategory.Maintainability,
          path: 'src/low.ts',
          title: '命名建议',
          description: '变量名可以更直观一些',
          status: GitFindingStatus.Open,
        },
        {
          id: 'f2',
          severity: FindingSeverity.Blocker,
          category: FindingCategory.Correctness,
          path: 'src/pay.ts',
          title: '缺少幂等键校验',
          description: '重复回调会重复扣款',
          suggestion: longSuggestion,
          status: GitFindingStatus.Open,
        },
        {
          id: 'f3',
          severity: FindingSeverity.Major,
          category: FindingCategory.Security,
          path: 'src/auth.ts',
          title: '已忽略的问题',
          description: '测试代码中的假令牌',
          status: GitFindingStatus.Dismissed,
        },
      ],
    } as unknown as GitReviewDTO;

    const extracted = extractGitReviewMemoryCandidates(review);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.sourceKind).toBe(MemoryCandidateSourceKind.GitReview);
    expect(extracted[0]?.content).toContain('[代码审查·src/pay.ts] 缺少幂等键校验');
    expect(Array.from(extracted[0]?.content ?? '').length).toBeLessThanOrEqual(ASSISTANT_MEMORY_MAX_CHARS);
  });
});
