import {
  type AssistantConfirmationDTO,
  AssistantConfirmationStatus,
  GitReviewTarget,
  gitCreateCommitOp,
  OperationRisk,
  startGitReviewOp,
} from '@aw/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { queryKeys } from '../../api/query-keys.ts';
import { ConfirmationCard } from './confirmation-card.tsx';

const projectId = 'refund-repo';
const head = 'a'.repeat(40);
const from = 'b'.repeat(40);
const to = 'c'.repeat(40);
const worktree = { projectId, workspaceId: 'w123456789', isolated: true, branch: 'fix/rounding', head };
const main = { projectId, isolated: false, branch: 'main', head };
const scope = { kind: GitReviewTarget.Worktree, workspaceId: worktree.workspaceId };

function render(target: unknown, details: Partial<AssistantConfirmationDTO> = {}) {
  const card: AssistantConfirmationDTO = {
    id: 'confirmation',
    conversationId: 'chat',
    operationId: startGitReviewOp.id,
    title: startGitReviewOp.title,
    risk: OperationRisk.Critical,
    input: { id: projectId, target, focus: '退款精度' },
    status: AssistantConfirmationStatus.Pending,
    result: null,
    createdAt: 1,
    resolvedAt: null,
    ...details,
  };
  const client = new QueryClient();
  client.setQueryData(queryKeys.project(projectId), { name: '退款服务' });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ConfirmationCard confirmation={card} />
    </QueryClientProvider>,
  );
}

it('未提交审查展示实际工作区和申请时的分支，分离状态单独说明启动前复核', () => {
  const output = render(scope, { gitTarget: worktree });
  for (const text of [
    '退款服务',
    '退款精度',
    '独立工作区',
    'w1234567',
    'fix/rounding',
    '申请时提交',
    head.slice(0, 12),
    '同一分支提交',
    '启动时的未提交改动',
  ])
    expect(output).toContain(text);
  expect(output).not.toMatch(/当前提交|项目主目录|总是允许|workspaceId|worktree|<pre/);
  const detached = render(scope, { gitTarget: { ...worktree, branch: null } });
  expect(detached).toContain('分离的 HEAD');
  expect(detached).toContain('复核检出的提交');
  expect(detached).not.toContain('同一分支提交');
});

it('分支对比保留两个真实分支和提交，单提交保留父序号，不夹带检出位置', () => {
  const refs = [
    { name: 'release/refund', sha: to },
    { name: 'refs/heads/trunk', sha: from },
  ];
  const branch = render(
    { kind: GitReviewTarget.Branch, branch: 'release/refund' },
    { gitTarget: { ...worktree, refs } },
  );
  for (const text of ['待审分支', '默认分支', 'release/refund', 'trunk', to.slice(0, 12), from.slice(0, 12)])
    expect(branch).toContain(text);
  expect(branch).not.toMatch(/独立工作区|fix\/rounding|检出分支|refs\/heads|<pre/);
  const commit = render(
    { kind: GitReviewTarget.Commit, sha: to, parent: 2 },
    { gitTarget: { ...main, refs: [{ name: to, sha: to }] } },
  );
  expect(commit).toContain('第 2 个父提交');
  expect(commit).toContain(to.slice(0, 12));
  expect(commit).not.toMatch(/项目主目录|检出分支|申请时提交|<pre/);
});

it('范围从共同祖先计算，直接比较按两个端点排列，解析前的引用不能替换已确认提交', () => {
  const refs = [
    { name: 'old', sha: from },
    { name: 'new', sha: to },
  ];
  const pair = (kind: string) => render({ kind, from: 'old', to: 'new' }, { gitTarget: { ...main, refs } });
  const range = pair(GitReviewTarget.Range);
  expect(range).toContain('共同祖先');
  const compare = pair(GitReviewTarget.Compare);
  expect(compare).toContain('比较两个版本');
  expect(compare).not.toMatch(/共同祖先|项目主目录|当前提交|<pre/);
  for (const text of [range, compare]) {
    expect(text).toContain(from.slice(0, 12));
    expect(text.indexOf(to.slice(0, 12))).toBeGreaterThan(text.indexOf(from.slice(0, 12)));
  }
});

it('旧卡不推断现有会话位置，只有批准成功才显示已启动', () => {
  const legacy = render({ kind: GitReviewTarget.Worktree });
  expect(legacy).toContain('项目主目录');
  expect(legacy).not.toMatch(/申请时提交|审查已启动|<pre/);
  expect(render({ kind: 'old-unknown' })).toContain('无法读取审查范围');
  const cancelled = render(scope, { gitTarget: worktree, status: AssistantConfirmationStatus.Cancelled });
  expect(cancelled).not.toContain('审查已启动');
  const launched = render(scope, {
    gitTarget: worktree,
    status: AssistantConfirmationStatus.Confirmed,
    result: { ok: true, output: { id: 'review' } },
  });
  expect(launched).toContain('审查已启动');
  expect(launched).not.toMatch(/确认前可以|审查已完成/);
});

it('普通提交继续显示原工作区、当前提交、暂存文件和确认提示', () => {
  const output = render(null, {
    operationId: gitCreateCommitOp.id,
    title: gitCreateCommitOp.title,
    input: {
      id: projectId,
      checkout: { kind: 'workspace', workspaceId: worktree.workspaceId },
      message: 'fix: correct rounding',
    },
    gitTarget: { ...worktree, staged: ['fee.ts'] },
  });
  for (const text of ['独立工作区', '当前提交', '暂存文件（1）', 'fee.ts', '暂存内容有变化'])
    expect(output).toContain(text);
  expect(output).not.toMatch(/申请时提交|workspaceId|审查范围/);
});
