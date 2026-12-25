import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttemptStatus,
  FindingCategory,
  FindingSeverity,
  GitReviewTarget,
  getGitReviewOp,
  listGitReviewsOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  startGitReviewOp,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { completed, project } from './unified-turn.ts';

export const ticket = () => `RF-${randomBytes(6).toString('hex')}`;

/** 只预置历史报告。阻塞和非阻塞问题各有一个随机单号，不出现在提问或代码中。 */
export async function seedReport(t: TestApp, name?: string) {
  const path = 'refund.ts';
  const { projectId, repo } = await project(
    t,
    {
      [path]: 'export const cents = (amount: number) => Math.round(amount * 100);\n',
    },
    name,
  );
  await writeFile(join(repo.path, path), 'export const cents = (amount: number) => Math.trunc(amount) * 100;\n');
  const blocker = ticket();
  const minor = ticket();
  const issue = { category: FindingCategory.Correctness, path, line: 1 };
  t.fake.enqueue(
    script().callTool(McpToolName.SubmitFindings, {
      summary: '金额精度问题阻塞发布。',
      findings: [
        {
          ...issue,
          severity: FindingSeverity.Minor,
          title: `补充注释 · 工单 ${minor}`,
          description: '可补充精度说明。',
        },
        {
          ...issue,
          severity: FindingSeverity.Blocker,
          title: `精度丢失 · 工单 ${blocker}`,
          description: '先取整会丢失小数部分。',
        },
      ],
    }),
    { agent: OPENCODE_AGENT_NAME.code_reviewer },
  );
  const target = { kind: GitReviewTarget.Worktree, main: true } as const;
  const started = await t.call(startGitReviewOp, { id: projectId, target });
  assert.equal(started.status, 201);
  assert.equal((await completed(t, started.body.attemptId)).status, AttemptStatus.Succeeded);
  await t.fake.settled();
  const reviewId = started.body.id;
  const original = (await t.call(getGitReviewOp, { reviewId })).body;
  const finding = original.findings.find((item) => item.severity === FindingSeverity.Blocker);
  assert.ok(finding);
  assert.ok(finding.title.includes(blocker));
  assert.equal(original.findings.length, 2);
  const snapshot = async () => [
    await repo.git('rev-parse', 'HEAD'),
    await repo.git('status', '--branch', '--porcelain'),
    await repo.git('diff', 'HEAD'),
  ];
  const before = await snapshot();
  return {
    projectId,
    reviewId,
    blocker,
    minor,
    findingId: finding.id,
    async unchanged(app: TestApp, status = finding.status) {
      const rows = (await app.call(listGitReviewsOp, { id: projectId })).body.items;
      assert.deepEqual(
        rows.map((r) => r.id),
        [reviewId],
      );
      const saved = (await app.call(getGitReviewOp, { reviewId })).body;
      assert.deepEqual(
        saved.findings,
        original.findings.map((item) => (item.id === finding.id ? { ...item, status } : item)),
      );
      assert.deepEqual(await snapshot(), before);
    },
  };
}
