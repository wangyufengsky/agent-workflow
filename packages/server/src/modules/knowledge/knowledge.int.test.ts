import { existsSync, symlinkSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppError,
  answerDraft,
  askKnowledgeOp,
  CitationProblemCode,
  createInitiativeOp,
  createTaskOp,
  deleteKnowledgeOp,
  deleteProjectOp,
  ErrorCode,
  followUpKnowledgeOp,
  getAttemptOp,
  getKnowledgeOp,
  getModelSlotsOp,
  KNOWLEDGE_MANAGER_ROLE_KEY,
  type KnowledgeConversationDTO,
  type KnowledgeSources,
  KnowledgeTurnStatus,
  knowledgeCitationOp,
  listKnowledgeOp,
  McpToolName,
  PermissionDecision,
  PermissionMode,
  readonlyBashRules,
  resolveInboxOp,
  ServerEventType,
  setKnowledgePermissionModeOp,
  snapshotKnowledgeTaskMaterialOp,
  stopKnowledgeOp,
  type TranscriptPage,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { expectAttemptPermissions } from '../../../test/helpers/attempt-permissions.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, inboxOpens, workflowId } from '../../../test/helpers/tasks.ts';

const RESEARCHER = { agent: 'aw-researcher' };
const CODE_AND_DOCS: KnowledgeSources = { code: true, docs: true, database: false, web: false };
const REFUND = [
  'export function refund(amount: number) {',
  '  const fee = amount * 0.01;',
  '  return Math.round(amount - fee);',
  '}',
  '',
].join('\n');

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

async function project() {
  return addProject(t, {
    files: { 'src/refund.ts': REFUND, 'docs/refunds.md': '# Refunds\n\nRounded to whole yuan.\n' },
  });
}

const ENDED = ['succeeded', 'failed', 'aborted', 'interrupted'];
/** Subscribe before the action: the next research attempt to end. */
const turnEnds = () =>
  waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    (d) => d.attempt.kind === 'research' && ENDED.includes(d.attempt.status),
  );

/** Asks and waits until the turn ended and the researcher's scripted turns have played out. */
async function ask(projectId: string, question: string, sources = CODE_AND_DOCS): Promise<KnowledgeConversationDTO> {
  const ended = turnEnds();
  const res = await t.call(askKnowledgeOp, { projectId, question, sources });
  expect(res.status).toBe(201);
  await ended;
  await t.fake.settled();
  return (await t.call(getKnowledgeOp, { id: res.body.id })).body;
}

async function transcript(attemptId: string) {
  const res = await t.request({ method: 'GET', url: `/attempts/${attemptId}/transcript` });
  const page: TranscriptPage = JSON.parse(res.body);
  return page.entries;
}

/** Lines of text in the attempt's JSONL: each flush of a streaming part is one. */
async function rawTextLines(attemptId: string): Promise<number> {
  const file = join(t.dataDir, 'runs', 'knowledge', `${attemptId}.jsonl`);
  return (await readFile(file, 'utf8')).split('\n').filter((line) => line.includes('"kind":"text"')).length;
}

const answering = (answer = 'Here [1].') =>
  script().callTool('submit_answer', { answer, citations: [fileCitation('src/refund.ts', 1, 1)] });

const fileCitation = (path: string, start: number, end: number) => ({
  type: 'file',
  path,
  start_line: start,
  end_line: end,
});

describe('知识问答', () => {
  it('从校验后的回答保存所选资料，来源删除后仍可绑定，拒绝跨项目绑定', async () => {
    const { project: p } = await project();
    const { project: other } = await addProject(t);
    const answer = '采用以分为单位的退款计算 [1]。额外说明 [2]。';
    t.fake.enqueue(
      script().callTool('submit_answer', {
        answer,
        citations: [fileCitation('src/refund.ts', 2, 3), fileCitation('docs/refunds.md', 3, 3)],
      }),
      RESEARCHER,
    );
    const source = await ask(p.id, '如何改退款计算？');
    const turn = source.turns[0];
    if (turn === undefined) throw new Error('Missing saved answer');
    const input = { id: source.id, turnId: turn.id, from: 0, to: answer.indexOf('额外说明'), citations: [1] };
    const invalid = await t.call(snapshotKnowledgeTaskMaterialOp, { ...input, citations: [3] });
    expect(invalid.status).toBe(404);
    const saved = await t.call(snapshotKnowledgeTaskMaterialOp, input);
    expect(saved.status).toBe(201);
    expect(saved.body.origin).toMatchObject({
      kind: 'knowledge_answer',
      projectId: p.id,
      conversationId: source.id,
      turnId: turn.id,
    });
    await t.call(deleteKnowledgeOp, { id: source.id });
    expect((await t.call(snapshotKnowledgeTaskMaterialOp, input)).status).toBe(404);
    const draft = {
      workflowId: await workflowId(t, 'feature'),
      requirement: '按分计算退款差额',
      attachmentIds: [saved.body.id],
      start: false,
    };
    expect((await t.call(createTaskOp, { ...draft, projectId: other.id })).status).toBe(400);
    const breakdown = await t.call(createInitiativeOp, {
      projectId: other.id,
      requirement: draft.requirement,
      attachmentIds: draft.attachmentIds,
    });
    expect(breakdown.status).toBe(400);
    expect(breakdown.body).toMatchObject({ error: { code: ErrorCode.AttachmentSourceInvalid } });
    const task = await t.call(createTaskOp, { ...draft, projectId: p.id });
    expect(task.status).toBe(201);
    expect(task.body.attachments.map((a) => a.id)).toEqual([saved.body.id]);
    const snapshot = await t.request({ method: 'GET', url: `/attachments/${saved.body.id}/content` });
    expect(snapshot.body).toContain('采用以分为单位的退款计算');
    expect(snapshot.body).toContain('src/refund.ts:2-3');
    expect(snapshot.body).not.toContain('额外说明');
    expect(snapshot.body).not.toContain('docs/refunds.md');
  });

  it('研究员在项目仓库中只读研究，提交的回答带校验过的引用', async () => {
    const { project: p, repo } = await project();
    t.fake.enqueue(
      script().callTool('submit_answer', {
        answer: 'The refund is rounded in `refund()` [1]; the guide says so too [2].',
        citations: [fileCitation('src/refund.ts', 2, 3), fileCitation('./docs/refunds.md', 3, 3)],
      }),
      RESEARCHER,
    );

    const conversation = await ask(p.id, 'Where is the refund rounded?\nAnd why?');

    expect(t.fake.sessions).toHaveLength(1);
    expect(t.fake.sessions[0]).toMatchObject({
      directory: repo.path,
      agent: 'aw-researcher',
      title: 'Q&A · Where is the refund rounded?',
    });
    expectAttemptPermissions(t.fake.sessions[0]?.permission, readonlyBashRules(), McpToolName.SubmitAnswer);
    expect(t.fake.prompts[0]?.text).toContain('Where is the refund rounded?');
    expect(conversation).toMatchObject({
      title: 'Where is the refund rounded?',
      sources: CODE_AND_DOCS,
      project: { id: p.id, databaseCount: 0 },
    });
    expect(conversation.turns).toHaveLength(1);
    expect(conversation.turns[0]).toMatchObject({
      seq: 1,
      status: KnowledgeTurnStatus.Answered,
      attempt: { kind: 'research', status: 'succeeded' },
      answer: 'The refund is rounded in `refund()` [1]; the guide says so too [2].',
      citations: [
        {
          type: 'file',
          path: 'src/refund.ts',
          startLine: 2,
          endLine: 3,
          source: 'code',
          excerpt: '  const fee = amount * 0.01;\n  return Math.round(amount - fee);',
        },
        { type: 'file', path: 'docs/refunds.md', startLine: 3, endLine: 3, source: 'docs' },
      ],
    });

    const { body: list } = await t.call(listKnowledgeOp, { query: 'rounded' });
    expect(list.items).toEqual([
      expect.objectContaining({
        id: conversation.id,
        turnCount: 1,
        latest: expect.objectContaining({
          status: KnowledgeTurnStatus.Answered,
          answerExcerpt: 'The refund is rounded in refund(); the guide says so too.',
          citationCount: 2,
        }),
      }),
    ]);
    expect((await t.call(listKnowledgeOp, { query: '100%' })).body.items).toEqual([]);
  });

  it('无效引用整次被拒绝，每个问题带子码与 hint；修正后重提成功', async () => {
    const { project: p, repo } = await project();
    const outside = join(await mkdtemp(join(tmpdir(), 'aw-outside-')), 'secret.txt');
    await writeFile(outside, 'secret\n');
    symlinkSync(outside, join(repo.path, 'link.txt'));
    const valid = { answer: 'Rounded here [1].', citations: [fileCitation('src/refund.ts', 3, 3)] };
    t.fake.enqueue(
      script()
        .callTool('submit_answer', {
          answer: 'See [1] [2] [3] [4] [5] [6] [7] [9] and `arr[8]`.',
          citations: [
            fileCitation('src/missing.ts', 1, 1),
            fileCitation('src/refund.ts', 3, 9),
            fileCitation('../outside.ts', 1, 1),
            fileCitation('link.txt', 1, 1),
            fileCitation('.git/config', 1, 1),
            fileCitation('docs/refunds.md', 1, 1),
            { type: 'web', url: 'https://example.com/refunds' },
            fileCitation('src/refund.ts', 1, 1),
          ],
        })
        .callTool('submit_answer', valid),
      RESEARCHER,
    );

    const conversation = await ask(p.id, 'Where is the refund rounded?', { ...CODE_AND_DOCS, docs: false });

    const [rejected, accepted] = t.fake.toolCalls;
    expect(rejected).toMatchObject({ isError: true, result: { code: ErrorCode.KnowledgeCitationInvalid } });
    const { problems } = (rejected as { result: { details: { problems: Array<Record<string, unknown>> } } }).result
      .details;
    expect(problems.map((p) => [p.citation, p.code])).toEqual([
      [1, CitationProblemCode.FileNotFound],
      [2, CitationProblemCode.LineOutOfRange],
      [3, CitationProblemCode.OutsideProject],
      [4, CitationProblemCode.OutsideProject],
      [5, CitationProblemCode.OutsideProject],
      [6, CitationProblemCode.SourceNotSelected],
      [7, CitationProblemCode.SourceNotSelected],
      [8, CitationProblemCode.UnusedCitation],
      [9, CitationProblemCode.UnknownMarker],
    ]);
    expect(problems[1]).toMatchObject({ details: { lineCount: 4 } });
    expect(problems.every((p) => typeof p.hint === 'string' && p.hint.length > 0)).toBe(true);
    expect(accepted).toMatchObject({ isError: false, result: { accepted: true } });
    expect(conversation.turns[0]).toMatchObject({ status: KnowledgeTurnStatus.Answered, answer: valid.answer });
  });

  it('研究员只读：没有网络与写入，不能提交任务结果或向用户提问；白名单外的命令等待你允许', async () => {
    const { project: p } = await project();
    t.fake.enqueue(
      script()
        .callTool('submit_result', { summary: 'x' })
        .callTool('ask_user', { question: 'Which refund?', blocking: true })
        .requestPermission('bash', ['rm -rf src']),
      RESEARCHER,
    );
    const asked = waitForEvent(t.app.events, ServerEventType.InboxUpdated);
    const { body } = await t.call(askKnowledgeOp, { projectId: p.id, question: 'q', sources: CODE_AND_DOCS });
    await asked;

    expect((await t.call(getKnowledgeOp, { id: body.id })).body.turns[0]?.awaitingInput).toBe(true);
    expect(t.fake.toolCalls.map((c) => [c.name, (c.result as { code?: string }).code])).toEqual([
      ['submit_result', ErrorCode.McpToolNotAllowed],
      ['ask_user', ErrorCode.McpToolNotAllowed],
    ]);
    const rules = t.fake.sessions[0]?.permission ?? [];
    expectAttemptPermissions(rules, readonlyBashRules(), McpToolName.SubmitAnswer, [
      McpToolName.AskUser,
      McpToolName.SubmitResult,
    ]);
    expect(rules[0]).toEqual({ permission: 'bash', pattern: '*', action: 'ask' });

    // The first turn keeps waiting for the permission; the session is created before the call returns.
    t.fake.enqueue(answering(), RESEARCHER);
    await t.call(askKnowledgeOp, { projectId: p.id, question: 'q', sources: { ...CODE_AND_DOCS, web: true } });
    expectAttemptPermissions(
      t.fake.sessions[1]?.permission,
      [
        ...readonlyBashRules(),
        { permission: 'webfetch', pattern: '*', action: 'allow' },
        { permission: 'websearch', pattern: '*', action: 'allow' },
      ],
      McpToolName.SubmitAnswer,
    );
  });

  it('研究中切档保留现有审批，完全访问自动批准后续命令，追问沿用档位', async () => {
    const { project: p } = await addProject(t, {
      files: { 'src/退款规则.js': 'export const refund = 1;', 'docs/example.md': 'Example' },
    });
    const checksum = { command: 'cksum src/退款规则.js' };
    const unsafe = { command: 'cksum src/退款规则.js > output.txt' };
    const excluded = { command: 'cksum docs/example.md' };
    t.fake.enqueue(
      script()
        .requestPermission('bash', [checksum.command], checksum)
        .requestPermission('bash', [checksum.command], checksum)
        .requestPermission('bash', [unsafe.command], unsafe)
        .requestPermission('bash', [excluded.command], excluded)
        .callTool('submit_answer', { answer: 'Done', citations: [] }),
      RESEARCHER,
    );
    const asked = inboxOpens(t, 'permission');
    const { body: first } = await t.call(askKnowledgeOp, {
      projectId: p.id,
      question: 'Check the refund rule',
      sources: { ...CODE_AND_DOCS, docs: false },
    });
    const { item } = await asked;
    expect(first.permissionMode).toBe(PermissionMode.Ask);
    const { body: changed } = await t.call(setKnowledgePermissionModeOp, {
      id: first.id,
      permissionMode: PermissionMode.Full,
    });
    expect(changed.permissionMode).toBe(PermissionMode.Full);
    expect(changed.turns[0]?.awaitingInput).toBe(true);
    expect(t.fake.permissionReplies).toEqual([]);

    const ended = turnEnds();
    await t.call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Once } });
    await ended;
    await t.fake.settled();
    expect(t.fake.permissionReplies.map(({ reply }) => reply)).toEqual(['once', 'once', 'once', 'once']);

    t.fake.enqueue(
      script()
        .requestPermission('bash', [checksum.command], checksum)
        .callTool('submit_answer', { answer: 'Checked again', citations: [] }),
      RESEARCHER,
    );
    const continued = turnEnds();
    await t.call(followUpKnowledgeOp, { id: first.id, question: 'Check again' });
    await continued;
    const { body: final } = await t.call(getKnowledgeOp, { id: first.id });
    expect(final.permissionMode).toBe(PermissionMode.Full);
    expect(final.turns.at(-1)).toMatchObject({ answer: 'Checked again' });
    expect(t.fake.permissionReplies).toHaveLength(5);
  });

  it('续问沿用同一 opencode 会话；研究中不能续问或删除，停止后可以继续追问', async () => {
    const { project: p } = await project();
    t.fake.enqueue(script().hang(), RESEARCHER);
    const { body: first } = await t.call(askKnowledgeOp, { projectId: p.id, question: 'one', sources: CODE_AND_DOCS });
    expect(first.turns[0]?.status).toBe(KnowledgeTurnStatus.Researching);

    const busy = await t.call(followUpKnowledgeOp, { id: first.id, question: 'two' });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ error: { code: ErrorCode.KnowledgeConversationBusy } });
    expect((await t.call(deleteKnowledgeOp, { id: first.id })).status).toBe(409);
    expect((await t.call(deleteProjectOp, { id: p.id })).body).toMatchObject({
      error: { code: ErrorCode.KnowledgeConversationBusy },
    });

    const stopped = await t.call(stopKnowledgeOp, { id: first.id });
    expect(stopped.body.turns[0]?.status).toBe(KnowledgeTurnStatus.Stopped);
    expect((await t.call(stopKnowledgeOp, { id: first.id })).body).toMatchObject({
      error: { code: ErrorCode.StateTransitionInvalid },
    });
    await t.fake.settled();

    t.fake.enqueue(answering('Two [1].'), RESEARCHER);
    const ended = turnEnds();
    const res = await t.call(followUpKnowledgeOp, { id: first.id, question: 'two' });
    expect(res.status).toBe(200);
    await ended;
    await t.fake.settled();

    const { body: conversation } = await t.call(getKnowledgeOp, { id: first.id });
    expect(conversation.turns.map((turn) => [turn.seq, turn.question, turn.status])).toEqual([
      [1, 'one', KnowledgeTurnStatus.Stopped],
      [2, 'two', KnowledgeTurnStatus.Answered],
    ]);
    expect(t.fake.sessions).toHaveLength(1);
    expect(t.fake.prompts.map((prompt) => prompt.sessionId)).toEqual([t.fake.sessions[0]?.id, t.fake.sessions[0]?.id]);
    expect(t.fake.prompts[1]?.text).toContain('## Follow-up question\n\ntwo');
  });

  it('旧会话权限读取失败或等待读取时停止，均不发送追问，下一次仍可复用', async () => {
    const { project: p } = await project();
    t.fake.enqueue(answering(), RESEARCHER);
    const { id } = await ask(p.id, 'one');
    const first = t.fake.sessions[0];
    if (!first) throw new Error('Missing research session');
    const read = vi.spyOn(t.fake, 'sessionRules');
    try {
      read.mockRejectedValueOnce(new AppError(ErrorCode.OpencodeRequestFailed));
      const failed = turnEnds();
      await t.call(followUpKnowledgeOp, { id, question: 'aborted before prompt' });
      expect((await failed).attempt).toMatchObject({
        status: 'failed',
        error: { code: ErrorCode.OpencodeRequestFailed },
      });
      const pending = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      read.mockImplementationOnce(async () => {
        started.resolve();
        await pending.promise;
        return first.permission;
      });
      const queued = t.call(followUpKnowledgeOp, { id, question: 'cancel while checking' });
      await started.promise;
      try {
        expect((await t.call(stopKnowledgeOp, { id })).status).toBe(200);
      } finally {
        pending.resolve();
        await queued;
      }
      expect(t.fake.prompts).toHaveLength(1);
      expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
    } finally {
      read.mockRestore();
    }
    t.fake.enqueue(answering(), RESEARCHER);
    const answered = turnEnds();
    await t.call(followUpKnowledgeOp, { id, question: 'continue' });
    expect((await answered).attempt.status).toBe('succeeded');
    expect(t.fake.prompts.at(-1)?.sessionId).toBe(first.id);
  });

  it('研究员停下却没提交回答：提醒一次后这一轮失败', async () => {
    const { project: p } = await project();
    t.fake.enqueue(script().text('I think it is in refund.ts.'), RESEARCHER);
    const conversation = await ask(p.id, 'q');
    expect(conversation.turns[0]).toMatchObject({
      status: KnowledgeTurnStatus.Failed,
      attempt: { nudges: 1, error: { code: ErrorCode.AttemptNoResult } },
      answer: null,
    });
    expect(t.fake.prompts.at(-1)?.text).toContain('agent-workflow_submit_answer');
  });

  it('打开引用看原文：引用区间附近的窗口，改动后标出，文件删除或编号越界为 404', async () => {
    const { project: p, repo } = await project();
    t.fake.enqueue(
      script().callTool('submit_answer', { answer: 'Here [1].', citations: [fileCitation('src/refund.ts', 2, 3)] }),
      RESEARCHER,
    );
    const turn = (await ask(p.id, 'q')).turns[0];
    if (turn === undefined) throw new Error('no turn');

    expect((await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 })).body).toEqual({
      type: 'file',
      path: 'src/refund.ts',
      startLine: 2,
      endLine: 3,
      firstLine: 1,
      lines: REFUND.split('\n').slice(0, 4),
      lineCount: 4,
      changed: false,
    });
    await writeFile(join(repo.path, 'src/refund.ts'), REFUND.replace('0.01', '0.02'));
    expect((await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 })).body).toMatchObject({ changed: true });

    const outOfRange = await t.call(knowledgeCitationOp, { turnId: turn.id, index: 2 });
    expect(outOfRange.status).toBe(404);
    expect(outOfRange.body).toMatchObject({ error: { code: ErrorCode.KnowledgeCitationNotFound } });
    await rm(join(repo.path, 'src/refund.ts'));
    const gone = await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 });
    expect(gone.status).toBe(404);
    expect(gone.body).toMatchObject({ error: { code: ErrorCode.KnowledgeSourceUnavailable } });
  });

  it('CRLF 换行的文件（Windows 检出）：引用的行与摘录不带回车符', async () => {
    const { project: p, repo } = await project();
    await writeFile(join(repo.path, 'src/crlf.ts'), 'const a = 1;\r\nconst b = 2;\r\n');
    t.fake.enqueue(
      script().callTool('submit_answer', { answer: 'Here [1].', citations: [fileCitation('src/crlf.ts', 1, 2)] }),
      RESEARCHER,
    );
    const turn = (await ask(p.id, 'q')).turns[0];
    if (turn === undefined) throw new Error('no turn');
    expect(turn.citations[0]).toMatchObject({ excerpt: 'const a = 1;\nconst b = 2;' });
    expect((await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 })).body).toMatchObject({
      lines: ['const a = 1;', 'const b = 2;'],
      lineCount: 2,
    });
  });

  it('删除对话同时删除它的研究记录；删除项目时一并删除对话', async () => {
    const { project: p } = await project();
    t.fake.enqueue(answering(), RESEARCHER);
    const first = await ask(p.id, 'one');
    t.fake.enqueue(answering(), RESEARCHER);
    const second = await ask(p.id, 'two');
    const transcript = (attemptId: string) => join(t.dataDir, 'runs', 'knowledge', `${attemptId}.jsonl`);
    const attemptOf = (c: KnowledgeConversationDTO) => c.turns[0]?.attempt.id ?? '';
    expect(existsSync(transcript(attemptOf(first)))).toBe(true);

    expect((await t.call(deleteKnowledgeOp, { id: first.id })).status).toBe(204);
    expect((await t.call(getKnowledgeOp, { id: first.id })).body).toMatchObject({
      error: { code: ErrorCode.KnowledgeConversationNotFound },
    });
    expect(existsSync(transcript(attemptOf(first)))).toBe(false);
    expect((await t.call(getAttemptOp, { id: attemptOf(first) })).status).toBe(404);

    expect((await t.call(deleteProjectOp, { id: p.id })).status).toBe(204);
    expect((await t.call(listKnowledgeOp, {})).body.items).toEqual([]);
    expect(existsSync(transcript(attemptOf(second)))).toBe(false);
  });

  it('刚回答完就删除对话：会话收尾的事件被忽略，之后的会话照常进行', async () => {
    const { project: p } = await project();
    t.fake.enqueue(answering(), RESEARCHER);
    const ended = turnEnds();
    const { body } = await t.call(askKnowledgeOp, { projectId: p.id, question: 'one', sources: CODE_AND_DOCS });
    await ended;
    // The session still winds down (the submit call returns, then the abort after it) when the rows go.
    expect((await t.call(deleteKnowledgeOp, { id: body.id })).status).toBe(204);
    await t.fake.settled();

    t.fake.enqueue(answering(), RESEARCHER);
    const next = await ask(p.id, 'two');
    expect(next.turns[0]?.status).toBe(KnowledgeTurnStatus.Answered);
    expect(t.logs.filter((l) => l.level >= 50)).toEqual([]);
  });

  it('流式回答：草稿在提交前细粒度地写进会话流；校验通过后以提交的正文为回答', async () => {
    const { project: p } = await project();
    const draft = 'The refund is rounded to cents in `refund()` before the fee is applied [1], see the guide.';
    t.fake.enqueue(
      script()
        .tool('read', { filePath: 'src/refund.ts' })
        .text(draft)
        .callTool('submit_answer', {
          answer: 'Rounded in `refund()` [1].',
          citations: [fileCitation('src/refund.ts', 3, 3)],
        }),
      RESEARCHER,
    );
    const turn = (await ask(p.id, 'Where is the refund rounded?')).turns[0];
    if (turn === undefined) throw new Error('no turn');

    const entries = await transcript(turn.attempt.id);
    const submitAt = entries.findIndex((e) => e.kind === 'tool_call' && e.data.tool === 'agent-workflow_submit_answer');
    const drafts = entries.slice(0, submitAt).filter((e) => e.kind === 'text');
    // Pages show each streaming part once; the raw lines are the flushes.
    expect(await rawTextLines(turn.attempt.id)).toBeGreaterThanOrEqual(Math.floor(draft.length / 24));
    expect(drafts.map((e) => (e.kind === 'text' ? e.data.text : ''))).toEqual([draft]);
    expect(answerDraft(entries.slice(0, submitAt))).toBe(draft);
    expect(turn).toMatchObject({ status: KnowledgeTurnStatus.Answered, answer: 'Rounded in `refund()` [1].' });
  });

  it('校验失败时这一轮仍在研究、没有回答，草稿保留；停止后草稿仍在，轮次为已停止', async () => {
    const { project: p } = await project();
    const draft = 'It is rounded in refund [1].';
    t.fake.enqueue(
      script()
        .text(draft)
        .callTool('submit_answer', { answer: draft, citations: [fileCitation('src/missing.ts', 1, 1)] })
        .hang(),
      RESEARCHER,
    );
    const rejected = waitForEvent(t.app.events, ServerEventType.AttemptTranscript, (d) =>
      d.entries.some((e) => e.kind === 'tool_result' && e.data.tool === 'agent-workflow_submit_answer'),
    );
    const { body } = await t.call(askKnowledgeOp, { projectId: p.id, question: 'q', sources: CODE_AND_DOCS });
    await rejected;

    const researching = (await t.call(getKnowledgeOp, { id: body.id })).body.turns[0];
    expect(researching).toMatchObject({ status: KnowledgeTurnStatus.Researching, answer: null, citations: [] });
    expect(answerDraft(await transcript(researching?.attempt.id ?? ''))).toBe(draft);

    const stopped = (await t.call(stopKnowledgeOp, { id: body.id })).body.turns[0];
    expect(stopped).toMatchObject({ status: KnowledgeTurnStatus.Stopped, answer: null });
    await t.fake.settled();
    expect(answerDraft(await transcript(stopped?.attempt.id ?? ''))).toBe(draft);
  });

  it('每一轮按选的模型发起并记录：首问、换模型续问、默认模型', async () => {
    const { project: p } = await project();
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'opencode/fake-model' });
    t.fake.enqueue(answering(), RESEARCHER);
    const ended = turnEnds();
    const { body } = await t.call(askKnowledgeOp, {
      projectId: p.id,
      question: 'one',
      sources: CODE_AND_DOCS,
      model: 'opencode/fake-model-2',
    });
    await ended;
    await t.fake.settled();
    for (const [question, model] of [
      ['two', 'opencode/fake-model'],
      ['three', undefined],
      ['four', null],
    ] as const) {
      t.fake.enqueue(answering(), RESEARCHER);
      const next = turnEnds();
      await t.call(followUpKnowledgeOp, { id: body.id, question, ...(model === undefined ? {} : { model }) });
      await next;
      await t.fake.settled();
    }

    const { body: conversation } = await t.call(getKnowledgeOp, { id: body.id });
    expect(conversation.turns.map((turn) => turn.model)).toEqual([
      'opencode/fake-model-2',
      'opencode/fake-model',
      'opencode/fake-model',
      null,
    ]);
    // The first message of each turn goes with its model, on the one session.
    const firsts = t.fake.prompts.filter((prompt) => !prompt.text.includes('agent-workflow_submit_answer`. Your'));
    expect(firsts.map((prompt) => prompt.model?.modelId ?? null)).toEqual([
      'fake-model-2',
      'fake-model',
      'fake-model',
      null,
    ]);
    expect(new Set(t.fake.prompts.map((prompt) => prompt.sessionId)).size).toBe(1);
    const { body: list } = await t.call(listKnowledgeOp, {});
    expect(list.items[0]?.latest.model).toBeNull();
    const invalid = await t.call(followUpKnowledgeOp, { id: body.id, question: 'five', model: 'no-slash' });
    expect(invalid.status).toBe(400);
  });

  it('配置内置角色「知识管理员」的模型与思考强度后，未指定单轮模型时自动生效，显式指定时覆盖角色模型', async () => {
    const { project: p } = await project();
    const role = t.app.services.roles.getByKey(KNOWLEDGE_MANAGER_ROLE_KEY);
    const effort = { model: 'opencode/fake-model', variant: 'deep' };
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'opencode/fake-model-2' });
    const updated = await t.call(updateRoleOp, { id: role.id, model: 'opencode/fake-model', effort });
    expect(updated.status).toBe(200);

    // 未指定单轮模型（省略 model）→ 使用角色模型、思考强度与角色提示词
    t.fake.enqueue(answering(), RESEARCHER);
    const first = await ask(p.id, 'role model default');
    expect(first.turns[0]?.model).toBe('opencode/fake-model');
    expect(t.app.services.attempts.roleIdOf(first.turns[0]?.attempt.id ?? '')).toBe(role.id);
    expect(t.fake.prompts[0]).toMatchObject({
      model: { providerId: 'opencode', modelId: 'fake-model' },
      efforts: [effort],
      system: role.prompt,
    });

    // 传入 model: null（前端「默认模型」选项）→ 仍使用知识管理员角色模型与思考强度
    t.fake.enqueue(answering(), RESEARCHER);
    const secondEnded = turnEnds();
    await t.call(followUpKnowledgeOp, { id: first.id, question: 'follow up null', model: null });
    await secondEnded;
    await t.fake.settled();
    expect(t.fake.prompts[1]).toMatchObject({
      model: { providerId: 'opencode', modelId: 'fake-model' },
      efforts: [effort],
      system: role.prompt,
    });

    // 单轮显式指定其他模型 → 覆盖角色模型
    t.fake.enqueue(answering(), RESEARCHER);
    const thirdEnded = turnEnds();
    await t.call(followUpKnowledgeOp, {
      id: first.id,
      question: 'override model',
      model: 'opencode/fake-model-2',
    });
    await thirdEnded;
    await t.fake.settled();
    const final = (await t.call(getKnowledgeOp, { id: first.id })).body;
    expect(final.turns.map((turn) => turn.model)).toEqual([
      'opencode/fake-model',
      'opencode/fake-model',
      'opencode/fake-model-2',
    ]);
    expect(t.fake.prompts[2]).toMatchObject({
      model: { providerId: 'opencode', modelId: 'fake-model-2' },
      system: role.prompt,
    });
  });

  it('项目没有关联数据库时不能把数据库选为资料来源', async () => {
    const { project: p } = await project();
    const res = await t.call(askKnowledgeOp, {
      projectId: p.id,
      question: 'q',
      sources: { code: false, docs: false, database: true, web: false },
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
    expect((await t.call(listKnowledgeOp, {})).body.items).toEqual([]);
  });
});
