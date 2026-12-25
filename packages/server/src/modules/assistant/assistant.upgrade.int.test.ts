import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  AssistantConfirmationStatus,
  AttemptStatus,
  confirmAssistantCallOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  DevelopmentWorkspaceStatus,
  deleteConversationOp,
  GitReviewTarget,
  getConversationOp,
  TranscriptEntryKind as Kind,
  listConfirmationsOp,
  listDelegationsOp,
  listGitReviewsOp,
  listSessionTimersOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_AGENT_NAME,
  SessionScheduleStatus,
  startGitReviewOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';
import { checkoutIdentity } from '../git/index.ts';

/** 用已发布的迁移前缀创建旧库。新版启动直接走应用自身的迁移。 */
async function legacyDatabase(dir: string, tag: string) {
  const source = fileURLToPath(new URL('../../../migrations/', import.meta.url));
  const migrations = join(dir, 'previous');
  const journal = join('meta', '_journal.json');
  const previous: { entries: { tag: string }[] } = JSON.parse(await readFile(join(source, journal), 'utf8'));
  const last = previous.entries.findIndex((e) => e.tag === tag);
  expect(last).toBeGreaterThanOrEqual(0);
  previous.entries = previous.entries.slice(0, last + 1);
  await mkdir(join(migrations, 'meta'), { recursive: true });
  await writeFile(join(migrations, journal), JSON.stringify(previous));
  for (const { tag } of previous.entries) await copyFile(join(source, `${tag}.sql`), join(migrations, `${tag}.sql`));
  const backup = join(dir, 'backup');
  const file = join(backup, DATABASE_FILE);
  openDatabase(file, migrations).close();
  return { backup, file, migrations };
}

it('0073 的委派与历史确认升级后可读，删除只影响升级副本，旧库和文件可配套恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-delegation-upgrade-'));
  const { backup, file, migrations } = await legacyDatabase(dir, '0073_collaboration_sources');
  const raw = new DatabaseSync(file);
  try {
    raw.exec(`
      INSERT INTO assistant_conversations(id,title,created_at,updated_at) VALUES
        ('parent','历史讨论',1,1), ('child','核对订单',1,1);
      INSERT INTO assistant_delegations(id,parent_id,child_id,goal,expected,directory,role,agent,mode,created_at,finished_at,outcome,result,source_seq)
        VALUES ('job','parent','child','核对订单','确认金额','./','readonly','readonly','ask',1,2,'completed','金额相符',3);
      INSERT INTO assistant_confirmations(id,conversation_id,operation_id,input,status,result,created_at,resolved_at)
        VALUES ('approval','parent','decks.create','{}','confirmed','{"ok":true}',1,2);
      INSERT INTO assistant_mcp_grants(conversation_id,name,tools) VALUES ('parent','git','["status"]');
    `);
  } finally {
    raw.close();
  }
  await writeFile(join(backup, 'notes.txt'), '保留资料');
  const dataDir = join(dir, 'upgraded');
  await cp(backup, dataDir, { recursive: true });
  const app = await createTestApp({ dataDir });
  try {
    const { body } = await app.call(listDelegationsOp, { id: 'parent' });
    expect(body.items).toMatchObject([{ id: 'job', childId: 'child', result: '金额相符', outcome: 'completed' }]);
    expect((await app.call(listConfirmationsOp, { id: 'parent' })).body.items).toMatchObject([
      { id: 'approval', result: { ok: true } },
    ]);
    const db = new DatabaseSync(join(dataDir, DATABASE_FILE), { readOnly: true });
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('SELECT tools FROM assistant_mcp_grants').get()?.tools).toBe('["status"]');
      expect(db.prepare('SELECT source_seq FROM assistant_delegations').get()?.source_seq).toBe(3);
    } finally {
      db.close();
    }
    expect((await app.call(deleteConversationOp, { id: 'parent' })).status).toBe(204);
    expect((await app.call(getConversationOp, { id: 'child' })).body.delegationParentId).toBe('parent');
  } finally {
    await app.close();
  }
  const restored = join(dir, 'restored');
  await cp(backup, restored, { recursive: true });
  const restoredFile = join(restored, DATABASE_FILE);
  openDatabase(restoredFile, migrations).close();
  const old = new DatabaseSync(restoredFile, { readOnly: true });
  try {
    expect(old.prepare('SELECT result FROM assistant_delegations WHERE parent_id=?').get('parent')?.result).toBe(
      '金额相符',
    );
    expect(await readFile(join(restored, 'notes.txt'), 'utf8')).toBe('保留资料');
  } finally {
    old.close();
  }
});

async function legacyReview(dir: string) {
  const { backup, file } = await legacyDatabase(dir, '0082_fts5_unified_search');
  const repo = await createTestRepo({ files: { 'main.txt': 'base\n', 'wb.txt': 'base\n' } });
  const isolated = join(dir, 'worktree');
  await repo.git('worktree', 'add', '-q', '-b', 'legacy-wb', isolated);
  await writeFile(join(repo.path, 'main.txt'), 'MAIN\n');
  await writeFile(join(isolated, 'wb.txt'), 'WB\n');
  // 2.0.14 的工作区审查只认项目主目录。旧卡直接保存操作入参，没有工作区快照。
  const input = { id: 'project', target: { kind: GitReviewTarget.Worktree } };
  const workspaceId = randomUUID();
  const agentId = randomUUID();
  const raw = new DatabaseSync(file);
  try {
    raw
      .prepare(`INSERT INTO projects(id,name,slug,repo_path,default_branch,created_at,updated_at)
      VALUES ('project','旧项目','legacy',?,'main',1,1)`)
      .run(repo.path);
    raw
      .prepare(`INSERT INTO assistant_workspaces(id,project_id,kind,directory,repo_path,branch,base_sha,original_paths,created_at,identity)
      VALUES (?,'project','isolated',?,?,'legacy-wb',?,'[]',1,?)`)
      .run(workspaceId, isolated, repo.path, await repo.git('rev-parse', 'HEAD'), checkoutIdentity(isolated));
    raw
      .prepare(`INSERT INTO assistant_development_agents(id,project_id,name,description,role,prompt,model,variant)
        VALUES (?,'project','核对员','项目专用','build','先核对金额','opencode/fake-model','deep')`)
      .run(agentId);
    raw
      .prepare(`INSERT INTO assistant_conversations(id,title,project_id,workspace_id,agent_id,isolated,created_at,updated_at)
        VALUES ('chat','历史审查','project',?,?,1,1,2)`)
      .run(workspaceId, agentId);
    raw.exec(`
      INSERT INTO assistant_conversations(id,title,project_id,pinned,archived,model,variant,created_at,updated_at)
        VALUES ('past','已归档','project',1,1,'opencode/fake-model','deep',1,2);
      INSERT INTO assistant_session_schedules(id,conversation_id,title,prompt,kind,spec,status,run_count,max_runs,created_at,updated_at)
        VALUES ('watch','chat','进度','核对进度','interval','15','paused',1,3,1,2);
    `);
    raw
      .prepare(`INSERT INTO assistant_confirmations(id,conversation_id,operation_id,input,status,created_at)
      VALUES ('approval','chat','gitReviews.start',?,'pending',2)`)
      .run(JSON.stringify(input));
  } finally {
    raw.close();
  }
  const link = { callId: 'original', tool: `${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_start` };
  // 旧桥接的工具事件带会话元信息，独立的确认卡只存业务参数。
  const request = { ...input, [MCP_SESSION_ARG]: 'old-session' };
  const output = JSON.stringify({ status: 'needs_confirmation', confirmation_id: 'approval' });
  const entries = [
    { seq: 1, ts: 1, messageId: 'user', kind: Kind.UserMessage, data: { text: '审查项目修改' } },
    { seq: 2, ts: 2, messageId: 'm', kind: Kind.ToolCall, data: { ...link, input: request } },
    { seq: 3, ts: 3, kind: Kind.Confirmation, data: { confirmationId: 'approval' } },
    { seq: 4, ts: 4, messageId: 'm', kind: Kind.ToolResult, data: { ...link, status: 'completed', output } },
  ];
  const history = join(backup, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR);
  await mkdir(history, { recursive: true });
  await writeFile(join(history, 'chat.jsonl'), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  return { backup, file, repo, isolated, input, entries, workspaceId, agentId };
}

it('0082 的直连审查卡保留主目录语义。升级后不随当前隔离工作区改向，二次冷启动不重做', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'aw-source-upgrade-')));
  const { backup, file, repo, isolated, input, entries, workspaceId, agentId } = await legacyReview(dir);
  const dataDir = join(dir, 'upgraded');
  await cp(backup, dataDir, { recursive: true });
  let t = await createTestApp({ dataDir });
  const id = 'chat';
  const preference = { model: 'opencode/fake-model', variant: 'deep' };
  const reviews = async () => (await t.call(listGitReviewsOp, { id: input.id })).body.items;
  const cards = async () => (await t.call(listConfirmationsOp, { id })).body.items;
  try {
    expect((await t.call(getConversationOp, { id })).body).toMatchObject({
      projectId: input.id,
      workspace: {
        id: workspaceId,
        kind: DevelopmentWorkspaceKind.Isolated,
        directory: isolated,
        status: DevelopmentWorkspaceStatus.Ready,
      },
      agent: { id: agentId, role: DevelopmentRole.Build, modelPreference: preference },
    });
    expect((await t.call(getConversationOp, { id: 'past' })).body).toMatchObject({
      pinned: true,
      archived: true,
      modelPreference: preference,
    });
    expect((await t.call(listSessionTimersOp, { conversationId: id })).body.schedules).toMatchObject([
      { id: 'watch', spec: '15', status: SessionScheduleStatus.Paused, runCount: 1, maxRuns: 3 },
    ]);
    expect(t.app.services.assistant.history(id).entries).toEqual(entries);
    expect(t.fake.prompts).toEqual([]);
    expect(await reviews()).toEqual([]);
    const [card] = await cards();
    expect(card).toMatchObject({
      id: 'approval',
      status: AssistantConfirmationStatus.Pending,
      operationId: startGitReviewOp.id,
      input,
    });
    expect(card?.input).toEqual(input);
    expect(card).not.toHaveProperty('gitTarget');
    t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary: '已核对', findings: [] }), {
      agent: OPENCODE_AGENT_NAME.code_reviewer,
    });
    expect((await t.call(confirmAssistantCallOp, { id: 'approval' })).body.result).toMatchObject({ ok: true });
    await t.fake.settled();
    const started = await reviews();
    expect(started).toMatchObject([{ status: AttemptStatus.Succeeded, files: [{ path: 'main.txt' }] }]);
    const [review] = started;
    if (!review) throw new Error('Missing approved review');
    expect(t.app.services.attempts.get(review.attemptId).directory).toBe(repo.path);
    expect(review.workspaceId).toBeUndefined();
    await t.close();
    t = await createTestApp({ dataDir });
    expect((await t.call(confirmAssistantCallOp, { id: 'approval' })).status).toBe(409);
    expect(await reviews()).toEqual(started);
    expect(await cards()).toMatchObject([{ id: 'approval', status: AssistantConfirmationStatus.Confirmed }]);
    expect(t.app.services.assistant.history(id).entries.slice(0, entries.length)).toEqual(entries);
    expect(t.fake.prompts).toEqual([]);
    const untouched = new DatabaseSync(file, { readOnly: true });
    try {
      expect(untouched.prepare('SELECT status FROM assistant_confirmations').get()?.status).toBe('pending');
      expect(untouched.prepare('SELECT id FROM git_reviews').all()).toEqual([]);
    } finally {
      untouched.close();
    }
  } finally {
    await t.close();
  }
});
