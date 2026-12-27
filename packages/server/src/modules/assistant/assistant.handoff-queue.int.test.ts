import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createDesignOp,
  deleteDesignOp,
  ErrorCode,
  GitFindingStatus,
  getGitReviewOp,
  McpToolName,
  openAssistantSourceOp,
  ServerEventType,
  startGitReviewOp,
  TranscriptEntryKind,
  updateGitFindingStatusOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

function cursor(id: string) {
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
  try {
    return db.prepare('select cursor from assistant_sources where conversation_id = ?').get(id)?.cursor;
  } finally {
    db.close();
  }
}

const idle = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);

it.each([false, true])(
  '离线交接时只保存位置，重启后有效来源送一次，失效来源不影响其他回执 · 删除 %s',
  async (remove) => {
    const projectId = (await addProject(t)).project.id;
    const made = await t.call(createDesignOp, { projectId, aiReviewEnabled: false });
    const section = made.body.sections.find((x) => x.selected);
    if (!section) throw new Error('Missing section');
    const source = { kind: 'design', id: made.body.id, targetKind: 'section', targetId: section.id } as const;
    const { dataDir, fake } = t;
    fake.crash();
    const { id } = (await t.call(openAssistantSourceOp, { source })).body;
    expect((await t.call(openAssistantSourceOp, { source })).body.id).toBe(id);
    expect(cursor(id)).toBe('');
    if (remove) expect((await t.call(deleteDesignOp, { id: source.id })).status).toBe(204);
    await t.app.services.assistant.deliver(id, '独立操作回执');
    expect(fake.prompts).toEqual([]);
    await t.close();
    t = await createTestApp({ dataDir, fake });
    if (t.app.services.assistant.get(id).busy) await idle(id);
    await fake.settled();
    expect(fake.prompts).toHaveLength(1);
    await t.app.services.assistant.flush(id);
    await fake.settled();
    expect(fake.prompts).toHaveLength(1);
    const text = fake.prompts[0]?.text;
    expect(text).toContain('独立操作回执');
    expect(text?.split('用户点击了「交给助手」')).toHaveLength(remove ? 1 : 2);
    const errors = t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.Error);
    if (remove) {
      expect(text).not.toContain(section.id);
      expect(errors).toMatchObject([{ data: { code: ErrorCode.DesignNotFound } }]);
      expect(cursor(id)).toBe('');
    } else {
      expect(text).toContain(section.id);
      expect(errors).toEqual([]);
      expect(cursor(id)).toBeTruthy();
      expect((await t.call(openAssistantSourceOp, { source })).body.id).toBe(id);
      expect(t.app.services.assistant.get(id).busy).toBe(false);
    }
  },
);

it('同一报告的两个位置分别送达，重复点击合并，首次请求失败后再读最新处置', async () => {
  const { project, repo } = await addProject(t, { files: { 'src/fee.ts': 'export const fee = 1;\n' } });
  await writeFile(join(repo.path, 'src/fee.ts'), 'export const fee = 2;\n');
  const finding = {
    severity: 'major',
    category: 'correctness',
    path: 'src/fee.ts',
    line: 1,
    title: '精度',
    description: '金额精度不足',
  };
  t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary: '完成', findings: [finding] }), {
    agent: 'aw-code-reviewer',
  });
  const started = await t.call(startGitReviewOp, { id: project.id, target: { kind: 'worktree' } });
  expect(started.status).toBe(201);
  await t.fake.settled();
  const reviewId = started.body.id;
  const issue = (await t.call(getGitReviewOp, { reviewId })).body.findings[0];
  if (!issue) throw new Error('Missing finding');
  expect(issue.status).toBe(GitFindingStatus.Open);
  const source = { kind: 'review', id: reviewId, tab: 'findings', findingId: issue.id } as const;

  const overview = { kind: 'review', id: reviewId, tab: 'overview' } as const;
  t.fake.crash();
  const {
    body: { id },
  } = await t.call(openAssistantSourceOp, { source });
  for (const location of [overview, source])
    expect((await t.call(openAssistantSourceOp, { source: location })).body.id).toBe(id);
  t.fake.reconnect();
  t.fake.failNextPrompt();
  await expect(t.app.services.assistant.flush(id)).rejects.toMatchObject({ code: ErrorCode.OpencodeRequestFailed });
  expect(cursor(id)).toBe('');
  expect(
    (await t.call(updateGitFindingStatusOp, { reviewId, findingId: issue.id, status: GitFindingStatus.Accepted })).body
      .findings[0]?.status,
  ).toBe(GitFindingStatus.Accepted);
  await t.app.services.assistant.flush(id);
  await t.fake.settled();
  const sent = t.fake.prompts.at(-1)?.text;
  expect(sent?.split('用户点击了「交给助手」')).toHaveLength(3);
  expect(sent).toContain(JSON.stringify(source));
  expect(sent).toContain(JSON.stringify(overview));
  expect(sent).toContain('"status":"accepted"');
  expect(sent).not.toContain('"status":"open"');
  expect(t.app.services.assistant.get(id).sources).toMatchObject([{ source }]);
  const reopened = await t.call(openAssistantSourceOp, { source });
  expect(reopened.body).toMatchObject({ id, busy: false });
  await t.fake.settled();
  expect(t.fake.prompts.filter((p) => p.text.includes('用户点击了「交给助手」'))).toHaveLength(1);
});
