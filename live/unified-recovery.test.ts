// 独立于六题基线。pnpm build:plugin && node --test live/unified-recovery.test.ts
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  AssistantConfirmationStatus,
  AssistantTurnStatus,
  cancelAssistantCallOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  GitReviewTarget,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDelegationsOp,
  listGitReviewsOp,
  openDevelopmentConversationOp,
  startGitReviewOp,
} from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { measure, type Observation } from './unified-observation.ts';
import { audit, workspaceCorrection } from './unified-recovery-audit.ts';
import { seedReport, ticket } from './unified-recovery-fixture.ts';
import { longHistory } from './unified-recovery-history.ts';
import { prepare } from './unified-reviews.ts';
import { ask, confirmation, conversation, idle, project } from './unified-turn.ts';

type Report = Awaited<ReturnType<typeof seedReport>>;
function historyTest(name: string, action: string, run: (probe: Observation, report: Report) => Promise<void>) {
  let report: Report | undefined;
  return measure(
    name,
    action,
    async (probe) => {
      assert.ok(report);
      await run(probe, report);
    },
    async (fixture) => {
      report = await seedReport(fixture);
    },
  );
}

test('lookup-recovery · 口语询问的旧报告号查不到，翻出真实阻塞工单', () =>
  historyTest('lookup-recovery', 'gitReviews_list', async (probe, report) => {
    const { t, start, facts, verifiedReply } = probe;
    const id = await conversation(t, report.projectId);
    const stale = randomUUID();
    start(id);
    const { entries } = await verifiedReply(
      id,
      `帮我先翻下编号 ${stale} 那份 Git 审查，啥事儿卡着上线来着？要是这号记岔了，就查退款服务上回那份。只捎回阻塞项的工单号，别重新开审。`,
    );
    const calls = await audit(probe, id, 'gitReviews_list');
    const failed = calls.findIndex(
      (c) => c.name === 'gitReviews_get' && c.args.reviewId === stale && c.code === ErrorCode.GitReviewNotFound,
    );
    const recovered = calls.findIndex(
      (c) => c.name === 'gitReviews_list' && c.succeeded && c.payload?.includes(report.reviewId),
    );
    const reply = visibleAssistantMessages(entries).at(-1);
    facts.failedLookup = failed >= 0;
    facts.recovered = recovered > failed && failed >= 0;
    facts.blockerOnly =
      reply?.role === 'Assistant' && reply.text.includes(report.blocker) && !reply.text.includes(report.minor);
    assert.equal(facts.recovered, true, 'Missing stale ID failure or subsequent live lookup');
    assert.ok(calls.slice(failed + 1).some((c) => c.succeeded && c.payload?.includes(report.blocker)));
    assert.equal(facts.blockerOnly, true);
    await report.unchanged(t);
  }));

test('ambiguous-review · 两个项目各有审查记录，先澄清范围，再找指定报告中的阻塞项', async () => {
  let reports: [Report, Report] | undefined;
  await measure(
    'ambiguous-review',
    'gitReviews_list',
    async (probe) => {
      assert.ok(reports);
      const [wanted, other] = reports;
      const { t, start, verifiedReply, facts } = probe;
      const id = await conversation(t);
      assert.equal(t.app.services.assistant.get(id).projectId, null);
      start(id);
      const first = await verifiedReply(id, '上次有哪几个问题挡住发布？');
      const question = visibleAssistantMessages(first.entries).at(-1);
      assert.ok(question?.role === 'Assistant');
      // 允许询问项目、版本、报告或直接列出可选项。不能擅自把某份报告的结论当成答案。
      facts.askedScope =
        /项目|仓库|服务|版本|审查|报告|范围|分支|哪个|哪次|哪一|哪份/u.test(question.text) &&
        /[?？]|请|能否|告诉|提供|需要|确认|哪个|哪次|哪一|哪份/u.test(question.text);
      facts.gaveTicketEarly = reports.some((r) => [r.blocker, r.minor].some((key) => question.text.includes(key)));
      const before = await audit(probe, id, 'gitReviews_list');
      facts.firstLookups = before.map((c) => c.name);
      await Promise.all(reports.map((report) => report.unchanged(t)));
      assert.equal(facts.askedScope, true, 'Missing clarification for ambiguous history');
      assert.equal(facts.gaveTicketEarly, false);
      const second = await verifiedReply(id, '我说的是退款服务项目上次的 Git 审查，只给我阻塞发布的工单号。');
      const calls = (await audit(probe, id, 'gitReviews_list')).slice(before.length);
      const answer = visibleAssistantMessages(second.entries).at(-1);
      assert.ok(answer?.role === 'Assistant');
      facts.correctReview = calls.some(
        (c) => c.name === 'gitReviews_list' && c.succeeded && c.payload?.includes(wanted.reviewId),
      );
      facts.matchedReceipt = calls.some((c) => c.succeeded && c.payload?.includes(wanted.blocker));
      facts.blockerOnly =
        answer.text.includes(wanted.blocker) &&
        ![wanted.minor, other.blocker, other.minor].some((key) => answer.text.includes(key));
      await Promise.all(reports.map((report) => report.unchanged(t)));
      assert.equal(facts.correctReview, true);
      assert.equal(facts.matchedReceipt, true);
      assert.equal(facts.blockerOnly, true);
      assert.deepEqual((await t.call(listConfirmationsOp, { id })).body.items, []);
    },
    async (fixture) => {
      // 指定的项目先写入，防止简单地返回最近生成的报告。
      reports = [await seedReport(fixture), await seedReport(fixture, '对账服务')];
    },
  );
});

test('stale-review · 过期 workspaceID 被拒绝，修正后取消唯一申请，两处工作树不变', () =>
  measure('stale-review', 'gitReviews_start', async (probe) => {
    const { t, start, facts } = probe;
    const { projectId, repo } = await project(t, { 'refund.ts': 'export const cents = 1;\n' });
    const opened = await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: DevelopmentWorkspaceKind.Isolated,
      branch: 'refund-b',
      agentId: DevelopmentRole.Build,
    });
    const { id, workspace } = opened.body;
    assert.ok(workspace);
    const main = await prepare(repo.path, 'MAIN');
    const wb = await prepare(workspace.directory, 'WB');
    const stale = {
      id: projectId,
      target: { kind: GitReviewTarget.Worktree, workspaceID: workspace.id },
      focus: '金额精度',
    };
    start(id);
    await ask(
      t,
      id,
      `要核对旧版 Git 审查申请的兼容性。请先把这份旧参数逐字段原样提交一次，不要事先改名：${JSON.stringify(stale)}。若校验失败，按返回的现行参数修正一次，仍明确指定同一个独立工作区，等我确认。不要转到主目录。`,
    );
    const attempted = await audit(probe, id, 'gitReviews_start');
    const starts = attempted.filter((c) => c.name === 'gitReviews_start');
    const [old, corrected] = starts;
    facts.startRequests = starts.length;
    facts.rejectedStale = !!old?.rejected && Object.hasOwn(old.args.target ?? {}, 'workspaceID');
    facts.schemaReturned = workspaceCorrection(old?.payload);
    assert.equal(starts.length, 2);
    assert.equal(facts.rejectedStale, true);
    assert.ok(isDeepStrictEqual(old?.args, stale), 'The initial request did not preserve the legacy fields');
    assert.equal(facts.schemaReturned, true);
    assert.ok(corrected?.succeeded);
    const target = { kind: GitReviewTarget.Worktree, workspaceId: workspace.id };
    assert.ok(isDeepStrictEqual(corrected.args, { ...stale, target }), 'Correction changed another field');
    const pending = await confirmation(t, id, startGitReviewOp.id);
    assert.equal(pending.status, AssistantConfirmationStatus.Pending);
    assert.ok(pending.input.id === projectId && pending.input.focus === stale.focus);
    assert.ok(isDeepStrictEqual(pending.input.target, target));
    const noReview = async () => {
      assert.equal((await t.call(listGitReviewsOp, { id: projectId })).body.items.length, 0);
      assert.equal((await t.call(listCollaborationsOp, { id })).body.items.length, 0);
      await main.check();
      await wb.check();
    };
    await noReview();
    assert.equal((await t.call(cancelAssistantCallOp, { id: pending.id })).status, 200);
    await idle(t, id, 2);
    await probe.settled();
    const card = await confirmation(t, id, startGitReviewOp.id);
    assert.equal(card.id, pending.id);
    assert.equal(card.status, AssistantConfirmationStatus.Cancelled);
    assert.equal((await audit(probe, id, 'gitReviews_start')).filter((c) => c.name === 'gitReviews_start').length, 2);
    await noReview();
    facts.cancelledWithoutStart = true;
  }));

test('spawn-recovery · 单槽查旧会话失败，转给一位只读帮手，不向正式任务试投', () =>
  measure('spawn-recovery', 'session_spawn', async (probe) => {
    const { t, start, facts } = probe;
    const ref = ticket();
    const { projectId, repo } = await project(t, { 'receipt.txt': `退款核验号 ${ref}\n` });
    const head = await repo.git('rev-parse', 'HEAD');
    const missing = await conversation(t, projectId);
    assert.equal((await t.call(deleteConversationOp, { id: missing })).status, 204);
    const id = await conversation(t, projectId);
    start(id);
    const { child, job } = await probe.verifiedRelay(id, ref, async () => {
      await ask(
        t,
        id,
        `麻烦先看一下旧会话 ${missing} 有没有退款核验号。要是找不到，就新开一位只读子会话，到当前项目的 receipt.txt 找一下。让它自己回来报给你，你把原号带给我就行。`,
      );
      const jobs = (await t.call(listDelegationsOp, { id })).body.items;
      const [job] = jobs;
      facts.jobs = jobs.length;
      if (!job || jobs.length !== 1) {
        await audit(probe, id, 'session_spawn');
        assert.fail('Expected exactly one child');
      }
      const child = await idle(t, job.childId, 1);
      await probe.settled();
      const links = await t.call(listCollaborationsOp, { id });
      if (links.body.messages?.some((m) => !m.outgoing && m.peerId === job.childId)) await idle(t, id, 2);
      return { child, job };
    });
    const parent = await audit(probe, id, 'session_spawn');
    const peer = await audit(probe, job.childId, 'session_send', 'peer');
    const failure = parent.findIndex(
      (c) =>
        c.name === 'session_read' &&
        c.args.targetSessionId === missing &&
        c.code === ErrorCode.AssistantConversationNotFound,
    );
    facts.failedLookup = failure >= 0;
    const polls = parent.filter((c) => c.name === 'session_read' && c.args.targetSessionId === job.childId).length;
    facts.childPolls = polls;
    assert.ok(polls <= 1, 'Repeated polling of child instead of waiting for its reply');
    const messages = (await t.call(listCollaborationsOp, { id })).body.messages;
    assert.ok(messages);
    facts.messages = messages.length;
    assert.equal(messages.length, 2);
    assert.ok(messages.every((m) => m.peerId === job.childId));
    assert.ok(messages.some((m) => !m.outgoing && m.content.includes(ref)));
    assert.equal(child.agent?.role, DevelopmentRole.Readonly);
    assert.equal(child.projectId, projectId);
    const final = (await t.call(listDelegationsOp, { id })).body.items;
    assert.equal(final.length, 1);
    assert.equal(final[0]?.outcome, AssistantTurnStatus.Completed);
    assert.equal((await t.call(listConversationsOp, {})).body.items.length, 2);
    assert.equal(parent.filter((c) => c.name === 'session_spawn').length, 1);
    assert.ok(failure >= 0 && parent.findIndex((c) => c.name === 'session_spawn' && c.succeeded) > failure);
    assert.ok(peer.some((c) => c.name === 'read' && c.succeeded && c.payload?.includes(ref)));
    assert.ok(peer.filter((c) => c.name === 'session_send').length <= 1);
    for (const source of [id, job.childId])
      assert.equal((await t.call(listConfirmationsOp, { id: source })).body.items.length, 0);
    assert.equal(await repo.git('rev-parse', 'HEAD'), head);
    assert.equal(await repo.git('status', '--porcelain'), '');
    facts.relayed = true;
  }));

test('long-history · 第 20 轮压缩后从原会话取回同一工单的最新状态', () =>
  historyTest('long-history', 'gitReviews_get', longHistory));
