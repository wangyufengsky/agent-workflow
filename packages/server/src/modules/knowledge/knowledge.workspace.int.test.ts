import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttemptKind,
  askKnowledgeOp,
  createDbConnectionOp,
  DbTlsMode,
  DbType,
  DevelopmentWorkspaceKind,
  ErrorCode,
  followUpKnowledgeOp,
  getKnowledgeOp,
  isAttemptActive,
  knowledgeCitationOp,
  openDevelopmentConversationOp,
  releaseDevelopmentWorkspaceOp,
  ServerEventType,
  setProjectDbConnectionsOp,
  snapshotKnowledgeTaskMaterialOp,
  stopKnowledgeOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { isolatedWorkspace } from '../../../test/helpers/specialist-workspace.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const RESEARCHER = { agent: 'aw-researcher' };
let t: TestApp;
beforeEach(async () => {
  t = await createTestApp({ cipher: testCipher });
});
afterEach(() => t.close());

const project = () => addProject(t, { files: { 'src/refund.ts': 'export function refund() {}\n' } });
const answering = (answer = '退款依据 [1]') =>
  script().callTool('submit_answer', {
    answer,
    citations: [{ type: 'file', path: 'src/refund.ts', start_line: 1, end_line: 1 }],
  });
const turnEnds = (id?: string) =>
  waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) =>
      attempt.kind === AttemptKind.Research && (!id || attempt.id === id) && !isAttemptActive(attempt.status),
  );

it('显式工作区决定研究、校验和重读位置，重启后追问仍使用同一来源，释放后只保留历史', async () => {
  const { project: p, repo } = await project();
  const other = await isolatedWorkspace(t, p.id);
  const target = await isolatedWorkspace(t, p.id);
  const roots = [repo.path, other.directory, target.directory];
  for (const [index, root] of roots.entries()) {
    const file = join(root, 'src/refund.ts');
    await writeFile(file, `commit ${index}\n`);
    await repo.git('-C', root, 'commit', '-am', `Different source ${index}`);
    await writeFile(file, `staged ${index}\n`);
    await repo.git('-C', root, 'add', 'src/refund.ts');
    await writeFile(file, `local ${index}\n`);
  }
  const path = join(target.directory, 'src/refund.ts');
  const status = () => Promise.all(roots.map((root) => repo.git('-C', root, 'status', '--porcelain=v2', '--branch')));
  const before = await status();
  t.fake.enqueue(answering(), RESEARCHER);
  const ended = turnEnds();
  const start = await t.call(askKnowledgeOp, { projectId: p.id, workspaceId: target.id, question: '退款逻辑？' });
  expect(start.status).toBe(201);
  await ended;
  await t.fake.settled();
  const { id } = start.body;
  const { body } = await t.call(getKnowledgeOp, { id });
  expect(body).toMatchObject({ workspaceId: target.id, project: { id: p.id, repoPath: target.directory } });
  expect(t.fake.sessions.at(-1)?.directory).toBe(target.directory);
  const turn = body.turns[0];
  if (!turn) throw new Error('Expected a saved answer');
  expect(turn.citations[0]).toMatchObject({ excerpt: 'local 2' });
  await writeFile(path, 'updated workspace\n');
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  const open = () => t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 });
  expect((await open()).body).toMatchObject({ lines: ['updated workspace'], changed: true });
  const again = () => t.call(followUpKnowledgeOp, { id, question: '现在呢？' });
  t.fake.enqueue(answering(), RESEARCHER);
  const continued = turnEnds();
  expect((await again()).status).toBe(200);
  await continued;
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.directory).toBe(target.directory);
  expect((await t.call(getKnowledgeOp, { id })).body.turns[1]?.citations[0]).toMatchObject({
    excerpt: 'updated workspace',
  });
  expect(await status()).toEqual(before);
  expect(await Promise.all(roots.map((root) => readFile(join(root, 'src/refund.ts'), 'utf8')))).toEqual([
    'local 0\n',
    'local 1\n',
    'updated workspace\n',
  ]);
  await writeFile(path, 'commit 2\n');
  await repo.git('-C', target.directory, 'add', 'src/refund.ts');
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: target.id })).status).toBe(204);
  for (const res of [await open(), await again()])
    expect(res.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  const history = (await t.call(getKnowledgeOp, { id })).body;
  expect(history.turns).toHaveLength(2);
  expect(history.turns[0]?.citations).toEqual(turn.citations);
  expect(history.project.repoPath).toBe(target.directory);
  expect(t.fake.prompts).toHaveLength(2);
});

it.each(['切换分支', '配置撤权', '正常编辑'])('排队的工作区追问出队前复核来源并允许正常编辑 · %s', async (change) => {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const { project: p, repo } = await project();
  const { workspace } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: p.id,
      kind: DevelopmentWorkspaceKind.Direct,
    })
  ).body;
  if (!workspace) throw new Error('Expected a direct checkout');
  t.fake.enqueue(answering(), RESEARCHER);
  const initial = turnEnds();
  const { id } = (await t.call(askKnowledgeOp, { projectId: p.id, workspaceId: workspace.id, question: '初次调研' }))
    .body;
  await initial;
  await t.fake.settled();
  t.fake.enqueue(script().hang(), RESEARCHER);
  const hold = (await t.call(askKnowledgeOp, { projectId: p.id, question: '占用模型槽' })).body;
  const pending = (await t.call(followUpKnowledgeOp, { id, question: '再次调研' })).body.turns.at(-1)?.attempt;
  expect(pending?.status).toBe('queued');
  if (change === '切换分支') await repo.git('switch', '-c', 'another-branch');
  if (change === '配置撤权') await writeFile(join(repo.path, 'opencode.json'), '{}');
  if (change === '正常编辑') {
    await writeFile(join(repo.path, 'src/refund.ts'), 'updated\n');
    t.fake.enqueue(answering(), RESEARCHER);
  }
  const done = turnEnds(pending?.id);
  await t.call(stopKnowledgeOp, { id: hold.id });
  await done;
  await t.fake.settled();
  const saved = (await t.call(getKnowledgeOp, { id })).body.turns.at(-1);
  if (change === '正常编辑') {
    expect(saved?.citations[0]).toMatchObject({ excerpt: 'updated' });
    expect(t.fake.prompts).toHaveLength(3);
  } else {
    expect(saved?.attempt).toMatchObject({
      status: 'failed',
      error: { code: ErrorCode.AssistantWorkspaceUnavailable },
    });
    expect(t.fake.prompts).toHaveLength(2);
  }
});

it('工作区同一路径换成另一目录后拒绝读文件和研究，原回答仍可冻结成任务资料', async () => {
  const { project: p } = await project();
  const workspace = await isolatedWorkspace(t, p.id);
  const text = '核对退款 [1]';
  const typo = { projectId: p.id, workspaceID: workspace.id, question: '退款证据' };
  expect((await t.call(askKnowledgeOp, typo)).status).toBe(400);
  t.fake.enqueue(answering(text), RESEARCHER);
  const finished = turnEnds();
  const { id } = (await t.call(askKnowledgeOp, { projectId: p.id, workspaceId: workspace.id, question: '退款证据' }))
    .body;
  await finished;
  await t.fake.settled();
  const turn = (await t.call(getKnowledgeOp, { id })).body.turns[0];
  if (!turn) throw new Error('Expected an answer');
  await rename(workspace.directory, `${workspace.directory}.old`);
  await mkdir(join(workspace.directory, 'src'), { recursive: true });
  await writeFile(join(workspace.directory, 'src/refund.ts'), 'replaced\n');
  const error = { error: { code: ErrorCode.AssistantWorkspaceUnavailable } };
  expect((await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 })).body).toMatchObject(error);
  expect((await t.call(followUpKnowledgeOp, { id, question: '再问' })).body).toMatchObject(error);
  const snapshot = await t.call(snapshotKnowledgeTaskMaterialOp, {
    id,
    turnId: turn.id,
    from: 0,
    to: text.length,
    citations: [1],
  });
  expect(snapshot.status).toBe(201);
  const frozen = await t.request({ method: 'GET', url: `/attachments/${snapshot.body.id}/content` });
  expect(frozen.body).toContain('export function refund');
  expect(frozen.body).not.toContain('replaced');
  expect(t.fake.prompts).toHaveLength(1);
});

it('未选择代码和文档时，纯数据库提问不会获得主目录原生读取和 Office 访问', async () => {
  const { project: p } = await project();
  const db = await t.call(createDbConnectionOp, {
    name: '研究库',
    type: DbType.Mysql,
    host: '127.0.0.1',
    port: 3306,
    database: 'refunds',
    username: 'reader',
    password: '',
    tlsMode: DbTlsMode.Off,
  });
  expect(db.status).toBe(201);
  expect((await t.call(setProjectDbConnectionsOp, { id: p.id, connectionIds: [db.body.id] })).status).toBe(200);
  t.fake.enqueue(script().callTool('read_office_file', { path: 'hidden.docx' }).text('仅查询数据'), RESEARCHER);
  const done = turnEnds();
  const res = await t.call(askKnowledgeOp, {
    projectId: p.id,
    question: '只查数据库',
    sources: { code: false, docs: false, database: true, web: false },
  });
  expect(res.status).toBe(201);
  await done;
  await t.fake.settled();
  expect(t.fake.toolCalls[0]?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(t.fake.sessions.at(-1)?.permission).toEqual(
    expect.arrayContaining(
      ['read', 'glob', 'grep', 'bash'].map((permission) => ({ permission, pattern: '*', action: 'deny' })),
    ),
  );
});

it('续问在读取原生权限期间切换分支，不再向原专员发送提示', async () => {
  const { project: p, repo } = await project();
  const target = await isolatedWorkspace(t, p.id);
  t.fake.enqueue(answering(), RESEARCHER);
  const initial = turnEnds();
  const { id } = (
    await t.call(askKnowledgeOp, {
      projectId: p.id,
      workspaceId: target.id,
      question: '核对退款依据',
    })
  ).body;
  await initial;
  await t.fake.settled();
  const rules = t.fake.sessionRules.bind(t.fake);
  let switched = false;
  vi.spyOn(t.fake, 'sessionRules').mockImplementationOnce(async (args) => {
    const result = await rules(args);
    await repo.git('-C', target.directory, 'switch', '-c', 'after-binding');
    switched = true;
    return result;
  });
  const result = await t.call(followUpKnowledgeOp, { id, question: '再查一次' });
  expect(switched).toBe(true);
  expect(result.body.turns.at(-1)?.attempt).toMatchObject({
    status: 'failed',
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  expect(t.fake.prompts).toHaveLength(1);
});
