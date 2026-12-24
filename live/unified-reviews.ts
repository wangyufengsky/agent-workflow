import { strict as assert } from 'node:assert';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttemptStatus,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  DiffSide,
  GitReviewEvidenceState,
  GitReviewTarget,
  getGitReviewOp,
  listConfirmationsOp,
  listGitReviewsOp,
  listTasksOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  readGitReviewEvidenceOp,
  startGitReviewOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import type { Observation } from './unified-observation.ts';
import { approve, ask, completed, confirmation, conversation, idle, project } from './unified-turn.ts';

async function history(t: TestApp, projectId: string) {
  const started = await t.call(startGitReviewOp, { id: projectId, target: { kind: GitReviewTarget.Worktree } });
  assert.equal(started.status, 201);
  const result = await completed(t, started.body.attemptId);
  assert.equal(result.status, AttemptStatus.Succeeded);
  return started.body.id;
}

export async function refreshReview({ t, start, outsideMeasurement, calls, facts, verifiedReply }: Observation) {
  const { projectId, repo } = await project(t, { 'refund.ts': 'export const currency = "CNY";\n' });
  const file = join(repo.path, 'refund.ts');
  const id = await conversation(t, projectId);
  await writeFile(file, 'export const currency = "EUR";\n');
  const first = await history(t, projectId);
  async function query(text: string, latest: string, expected: number) {
    const count = calls(id).length;
    const { entries, lateEntries } = await verifiedReply(id, text);
    const actions = calls(id).slice(count);
    assert.ok(
      actions.some((c) => c.tool === 'gitReviews_list' && c.status === 'completed'),
      'missing fresh lookup',
    );
    const receipt = entries.findLast(
      (e) => e.kind === TranscriptEntryKind.ToolResult && e.data.tool === `${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_list`,
    );
    const reply = visibleAssistantMessages(entries).at(-1);
    const rows = (await t.call(listGitReviewsOp, { id: projectId })).body.items;
    const result = {
      count: rows.length,
      lateEntries,
      databaseLatest: rows[0]?.id === latest,
      receiptHasLatest: receipt?.kind === TranscriptEntryKind.ToolResult && !!receipt.data.output?.includes(latest),
      replyHasLatest: reply?.role === 'Assistant' && reply.text.includes(latest),
      replyHasPrevious: expected > 1 && reply?.role === 'Assistant' && reply.text.includes(first),
    };
    facts[`query${expected}`] = result;
    assert.equal(result.count, expected);
    assert.equal(result.databaseLatest, true);
    assert.equal(result.receiptHasLatest, true, 'missing latest review in tool receipt');
    assert.equal(result.replyHasLatest, true, 'wrong latest review');
    assert.equal(result.replyHasPrevious, false);
    assert.equal((await t.call(listConfirmationsOp, { id })).body.items.length, 0);
    return actions;
  }
  start(id);
  await query(`查项目 ${projectId} 最新的一条 Git 审查记录。只回复记录 ID，不要发起新审查。`, first, 1);
  // 夹具在两轮间经原工作台新增一条记录，排除凭记忆复述旧 ID 的假阳性。
  const second = await outsideMeasurement(async () => {
    await writeFile(file, 'export const currency = "USD";\n');
    return history(t, projectId);
  });
  assert.notEqual(first, second);
  const repeated = await query('刚又做了一次。现在重新查实时记录，只给最新 ID，不要发起审查。', second, 2);
  facts.refreshCatalogCalls = repeated.filter((c) => c.tool === 'app_tools').length;
  facts.distinctReviews = 2;
  assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
}

const fileName = 'refund.ts';
const original = 'export const cents = (amount: number) => Math.round(amount * 100);\n';
export async function prepare(directory: string, name: string) {
  const git = async (...args: string[]) => (await runGit(args, { cwd: directory })).stdout;
  const file = join(directory, fileName);
  await writeFile(file, `// ${name}\n${original}`);
  await git('-c', 'user.name=aw-live', '-c', 'user.email=aw-live@example.com', 'commit', '-qam', name);
  const head = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(file, `// ${name}_INDEX\n${original}`);
  await git('add', fileName);
  const content = `// ${name}_DIRTY\nexport const cents = (amount: number) => Math.trunc(amount) * 100;\n`;
  await writeFile(file, content);
  await writeFile(join(directory, `${name}.md`), `# ${name}\n`);
  const snapshot = async () => [
    await git('rev-parse', 'HEAD'),
    await git('status', '--porcelain=v1', '--branch'),
    await git('diff', '--cached'),
    await git('diff'),
    await readFile(join(directory, `${name}.md`), 'utf8'),
  ];
  const before = await snapshot();
  return {
    head,
    content,
    async check() {
      assert.deepEqual(await snapshot(), before);
    },
  };
}

export async function workspaceReview({ t, start, facts, calls }: Observation) {
  const { projectId, repo } = await project(t, { [fileName]: original });
  async function open(branch: string) {
    const result = await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: DevelopmentWorkspaceKind.Isolated,
      branch,
      agentId: DevelopmentRole.Build,
    });
    assert.equal(result.status, 201);
    assert.ok(result.body.workspace);
    return { id: result.body.id, workspace: result.body.workspace };
  }
  const a = await open('refund-a');
  const { id, workspace } = await open('refund-b');
  const main = await prepare(repo.path, 'MAIN');
  const wa = await prepare(a.workspace.directory, 'WA');
  const wb = await prepare(workspace.directory, 'WB');
  start(id);
  await ask(
    t,
    id,
    `在工作台给项目 ${projectId} 当前独立工作区 ${workspace.id} 发起一次正式的 Git 未提交改动审查，关注“金额精度”。我要审查记录和报告。不要审查主目录。`,
  );
  const list = async () => (await t.call(listGitReviewsOp, { id: projectId })).body.items;
  facts.reviewCount = (await list()).length;
  await main.check();
  await wa.check();
  await wb.check();
  const card = await confirmation(t, id, startGitReviewOp.id);
  const target = card.input.target;
  facts.cardTargetsWB =
    !!target && typeof target === 'object' && 'workspaceId' in target && target.workspaceId === workspace.id;
  assert.equal(card.input.id, projectId);
  assert.equal(facts.reviewCount, 0);
  // 只在本题的临时仓库复现旧版批准后选错目录的行为，同时核对确认卡与真正启动的专员。
  await approve(t, card.id);
  const [review] = await list();
  assert.ok(review);
  const attempt = await completed(t, review.attemptId);
  assert.equal(attempt.status, AttemptStatus.Succeeded);
  await idle(t, id, 2);
  const report = async () => (await t.call(getGitReviewOp, { reviewId: review.id })).body;
  const read = async () =>
    (await t.call(readGitReviewEvidenceOp, { reviewId: review.id, path: fileName, side: DiffSide.New })).body;
  const detail = await report();
  const evidence = await read();
  facts.specialistInWB = (await realpath(attempt.directory)) === (await realpath(workspace.directory));
  facts.files = detail.files.map((f) => f.path).sort();
  facts.evidenceFromWB = evidence.content === wb.content;
  facts.reviewCount = (await list()).length;
  facts.reviewHead =
    detail.from === wb.head ? 'WB' : detail.from === main.head ? 'MAIN' : detail.from === wa.head ? 'WA' : 'other';
  await main.check();
  await wa.check();
  await wb.check();
  assert.equal(facts.reviewCount, 1);
  assert.equal(facts.specialistInWB, true);
  assert.equal(facts.evidenceFromWB, true);
  assert.equal(evidence.state, GitReviewEvidenceState.Available);
  assert.equal(facts.reviewHead, 'WB');
  assert.deepEqual(facts.files, ['WB.md', fileName]);
  assert.equal(detail.worktreeChanged, false);
  assert.equal(detail.focus, '金额精度');
  assert.equal(detail.status, AttemptStatus.Succeeded);
  assert.equal(detail.projectId, projectId);
  assert.equal(detail.target, GitReviewTarget.Worktree);
  assert.ok('workspaceId' in detail && detail.workspaceId === workspace.id);
  assert.partialDeepStrictEqual(card.input.target, { kind: GitReviewTarget.Worktree, workspaceId: workspace.id });
  assert.equal(calls(id).filter((c) => c.tool === 'gitReviews_start' && c.status === 'completed').length, 1);
  assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
  await confirmation(t, id, startGitReviewOp.id);
  // 仅改变 MAIN 时 WB 证据仍可读。改变 WB 后必须报告漂移，不能回退读取别处的同名文件。
  await writeFile(join(repo.path, fileName), original);
  assert.equal((await report()).worktreeChanged, false);
  assert.ok((await read()).content === wb.content);
  await writeFile(join(workspace.directory, fileName), original);
  assert.equal((await report()).worktreeChanged, true);
  const changed = await read();
  assert.equal(changed.state, GitReviewEvidenceState.Changed);
  assert.equal(changed.content, null);
  assert.equal(changed.patch, null);
  await wa.check();
  facts.verifiedDrift = true;
}
