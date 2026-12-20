import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  acceptMemoryCandidateOp,
  dismissMemoryCandidateOp,
  ErrorCode,
  FindingCategory,
  FindingSeverity,
  listAssistantMemoriesOp,
  listMemoryCandidatesOp,
  MemoryCandidateSourceKind,
  MemoryCandidateStatus,
  ServerEventType,
  startGitReviewOp,
} from '@aw/shared';
import { afterEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let app: TestApp | undefined;
afterEach(() => app?.close());

it('代码审查完成后零 AI 自动提炼候选经验，支持编辑入库、忽略与幂等去重', async () => {
  app = await createTestApp();
  const t = app;
  const { repo, project } = await addProject(t, { files: { 'src/refund.ts': 'export const fee = 1;\n' } });
  await repo.git('checkout', '-q', '-b', 'feature');
  await writeFile(join(repo.path, 'src/refund.ts'), 'export const fee = 2;\nexport const rate = 0.5;\n');
  await repo.git('commit', '-q', '-am', 'Update fee');
  await repo.git('checkout', '-q', 'main');

  t.fake.enqueue(
    script().callTool('submit_findings', {
      summary: '发现两处可沉淀的工程约束',
      findings: [
        {
          severity: FindingSeverity.Blocker,
          category: FindingCategory.Correctness,
          path: 'src/refund.ts',
          line: 1,
          title: '禁止在接口中吞掉错误',
          description: '捕获异常后未上抛导致调用方误判成功',
          suggestion: '统一转为 AppError 上抛，由错误边界处理',
        },
        {
          severity: FindingSeverity.Major,
          category: FindingCategory.Maintainability,
          path: 'src/refund.ts',
          line: 2,
          title: '日期格式化需显式指定时区',
          description: '依赖宿主机时区会导致跨环境测试抖动',
          suggestion: '始终通过统一 Clock 与时区工具格式化时间',
        },
      ],
    }),
  );

  const done = waitForEvent(t.app.events, ServerEventType.GitReviewUpdated, (data) => data.projectId === project.id);
  const started = (await t.call(startGitReviewOp, { id: project.id, target: { kind: 'branch', branch: 'feature' } }))
    .body;
  await done;
  await t.fake.settled();

  const pending = (
    await t.call(listMemoryCandidatesOp, {
      projectId: project.id,
      sourceId: started.id,
      status: MemoryCandidateStatus.Pending,
    })
  ).body.items;
  expect(pending).toHaveLength(2);
  expect(pending.every((item) => item.sourceKind === MemoryCandidateSourceKind.GitReview)).toBe(true);

  const [first, second] = pending;
  if (!first || !second) throw new Error('Expected two candidates');

  // 编辑并采纳第一条 -> 写入正式项目记忆，再次采纳报 409
  const accepted = (
    await t.call(acceptMemoryCandidateOp, {
      id: first.id,
      content: '接口错误处理约定：统一转为 AppError 上抛，禁止空 catch 吞错',
    })
  ).body;
  expect(accepted.candidate.status).toBe(MemoryCandidateStatus.Accepted);
  expect(accepted.candidate.memoryId).toBe(accepted.memory.id);
  expect(accepted.memory.projectId).toBe(project.id);

  const memories = (await t.call(listAssistantMemoriesOp, {})).body.items;
  expect(memories).toEqual([
    expect.objectContaining({
      id: accepted.memory.id,
      projectId: project.id,
      content: '接口错误处理约定：统一转为 AppError 上抛，禁止空 catch 吞错',
    }),
  ]);

  const repeat = await t.call(acceptMemoryCandidateOp, { id: first.id });
  expect(repeat.status).toBe(409);
  expect(repeat.body).toMatchObject({ error: { code: ErrorCode.AssistantMemoryCandidateResolved } });

  // 忽略第二条
  const dismissed = (await t.call(dismissMemoryCandidateOp, { id: second.id })).body;
  expect(dismissed.status).toBe(MemoryCandidateStatus.Dismissed);

  const remainingPending = (
    await t.call(listMemoryCandidatesOp, { projectId: project.id, status: MemoryCandidateStatus.Pending })
  ).body.items;
  expect(remainingPending).toEqual([]);
});
