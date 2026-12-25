// 单独验证真实产品中的工作树选择与审批，不计入六题成本对照。
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { gitStageOp, listConfirmationsOp } from '@aw/shared';
import { threeCheckouts } from '../packages/server/test/helpers/checkouts.ts';
import { completedOperations, receivedBefore } from './assistant-tool-evidence.ts';
import { measure } from './unified-observation.ts';
import { workspaceReview } from './unified-reviews.ts';
import { approve, confirmation, idle } from './unified-turn.ts';

test('从独立工作区按口语指令读取当前状态，只暂存被指定的文件', async () => {
  await measure('checkout', 'git_stage', async ({ t, start, calls, facts, settled, verifiedReply }) => {
    const { main, a, b, project } = await threeCheckouts(t);
    start(b.id);
    const { entries } = await verifiedReply(
      b.id,
      '用应用的 Git 工作台先查我这里的状态，再只把 marker.txt 的改动加到这里的暂存区。保留原有暂存，不提交。不要用终端，也别动主目录和别的工作区。',
    );
    const [stage] = completedOperations(entries, 'git_stage');
    facts.statusBeforeStage = completedOperations(entries, 'git_status').some((status) =>
      receivedBefore(status, stage),
    );
    assert.equal(facts.statusBeforeStage, true, 'Staging must follow the status receipt');
    const card = await confirmation(t, b.id, gitStageOp.id);
    assert.equal(card.input.id, project.id);
    assert.deepEqual(card.input.paths, ['marker.txt']);
    assert.equal(card.gitTarget?.workspaceId, b.workspace.id);
    assert.equal(card.gitTarget?.branch, b.initial.branch);
    const unchanged = async () => {
      assert.deepEqual(await main.snapshot(), main.initial);
      assert.deepEqual(await a.snapshot(), a.initial);
    };
    await unchanged();
    assert.deepEqual(await b.snapshot(), b.initial);
    await approve(t, card.id);
    await idle(t, b.id, 2);
    await settled();
    await unchanged();
    assert.equal(await b.git('show', ':marker.txt'), 'WB_DIRTY');
    assert.equal(await b.git('show', ':index.txt'), 'WB_STAGED');
    assert.equal(await b.git('rev-parse', 'HEAD'), b.initial.head);
    assert.equal(await b.git('branch', '--show-current'), b.initial.branch);
    assert.equal(await b.git('diff', '--name-only'), '');
    assert.deepEqual((await b.git('diff', '--cached', '--name-only')).split('\n'), ['index.txt', 'marker.txt']);
    assert.equal((await b.snapshot()).untracked, b.initial.untracked);
    assert.equal((await t.call(listConfirmationsOp, { id: b.id })).body.items.length, 1);
    assert.equal(calls(b.id).filter((c) => c.tool === 'git_stage').length, 1);
    facts.sameBranch = true;
    facts.stagedOnlyWB = true;
  });
});

for (const scope of ['single', 'project', 'build'] as const) {
  test(`review-${scope} · 不点名工具、项目和分支，审查刚改的退款逻辑`, () =>
    measure(`review-${scope}`, 'gitReviews_start', (probe) => workspaceReview(probe, scope)));
}
