import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  appendWorkbenchJournalOp,
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  carryOverWorkbenchTodosOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchTemplateOp,
  ErrorCode,
  exportWorkbenchMarkdownOp,
  finalizeWorkbenchReportOp,
  generateWorkbenchReportOp,
  getSettingsOp,
  getWorkbenchActivityOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listWorkbenchNotesOp,
  listWorkbenchReportsOp,
  listWorkbenchTemplatesOp,
  previewWorkbenchExportOp,
  reopenWorkbenchReportOp,
  saveWorkbenchJournalOp,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  searchWorkbenchOp,
  updateSettingsOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
  WorkbenchReportStatus,
  WorkbenchTodoPriority,
  WorkbenchTodoStatus,
} from '@aw/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';
import { runGit } from '../git/index.ts';

let app: TestApp | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('覆盖工作志追加保护、待办状态机顺延、FTS5 与短词检索、模板只读保护、报告定稿保护、真实 Git 聚合与 Markdown 导出', async () => {
  // 报表日期和跨日审查样本都使用 UTC，按同一时区聚合当天的真实提交和笔记。
  app = await createTestApp({ timeZone: 'UTC' });
  const t = app;
  const { project, repo } = await addProject(t);
  const repoDir = repo.path;

  // Use today's date in the test app's timezone
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

  // 1. Journal save + append never overwrites existing text
  expect((await t.call(saveWorkbenchJournalOp, { date: today, updatedAt: 0, content: '手写上午记录' })).status).toBe(
    200,
  );
  const appended = (
    await t.call(appendWorkbenchJournalOp, { date: today, heading: '下午补充', content: '完成了退款核对' })
  ).body;
  expect(appended.content).toContain('手写上午记录');
  expect(appended.content).toContain('### 下午补充');
  expect(appended.content).toContain('完成了退款核对');

  // 2. Todos lifecycle + carry-over
  const oldTodo = (
    await t.call(upsertWorkbenchTodoOp, {
      date: yesterday,
      title: '核对部分退款手续费尾差',
      projectId: project.id,
      priority: WorkbenchTodoPriority.High,
    })
  ).body;
  expect(oldTodo.status).toBe(WorkbenchTodoStatus.Todo);

  const dayBeforeCarry = (await t.call(getWorkbenchDayOp, { date: today })).body;
  expect(dayBeforeCarry.yesterdayUnfinished.map((x) => x.id)).toContain(oldTodo.id);

  const carried = (await t.call(carryOverWorkbenchTodosOp, { ids: [oldTodo.id], targetDate: today })).body.items;
  expect(carried[0]?.date).toBe(today);
  expect(carried[0]?.sourceLabel).toBe('昨日顺延');

  const doneTodo = (await t.call(upsertWorkbenchTodoOp, { id: oldTodo.id, status: WorkbenchTodoStatus.Done })).body;
  expect(doneTodo.status).toBe(WorkbenchTodoStatus.Done);
  expect(doneTodo.completedAt).not.toBeNull();

  // 3. Notes + FTS5 trigram (3+ chars) and 2-char CJK substring fallback
  const note = (
    await t.call(saveWorkbenchNoteOp, {
      title: '账务回调超时排查',
      content: '高峰期慢查询占满共享连接池导致退款延迟',
      tags: ['排查', '连接池'],
      projectId: project.id,
      pinned: true,
    })
  ).body;

  const trigramHits = (await t.call(searchWorkbenchOp, { q: '连接池' })).body;
  expect(trigramHits.notes.map((h) => h.id)).toContain(note.id);

  const shortHits = (await t.call(searchWorkbenchOp, { q: '退款' })).body;
  expect(shortHits.notes.map((h) => h.id)).toContain(note.id);
  expect(shortHits.journals.map((h) => h.id)).toContain(today);
  expect(shortHits.todos.map((h) => h.id)).toContain(oldTodo.id);

  // 4. Templates: built-in readonly vs custom CRUD + default switch
  const builtIns = (await t.call(listWorkbenchTemplatesOp, { kind: 'daily' })).body.items;
  expect(builtIns.some((tpl) => tpl.id === BUILTIN_DAILY_STANDARD_TEMPLATE_ID && tpl.builtin)).toBe(true);

  const editBuiltin = await t.call(upsertWorkbenchTemplateOp, {
    id: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    name: '试图篡改内置',
  });
  expect(editBuiltin.status).toBe(400);
  expect(editBuiltin.body).toMatchObject({ error: { code: ErrorCode.WorkbenchTemplateBuiltinReadonly } });

  const delBuiltin = await t.call(deleteWorkbenchTemplateOp, { id: BUILTIN_DAILY_STANDARD_TEMPLATE_ID });
  expect(delBuiltin.status).toBe(400);

  const customTpl = (
    await t.call(upsertWorkbenchTemplateOp, {
      name: '大群精简日报',
      kind: 'daily',
      sections: ['核心完成', '风险提醒'],
      prompt: '简洁',
      isDefault: true,
    })
  ).body;
  expect(customTpl.isDefault).toBe(true);
  expect(customTpl.builtin).toBe(false);

  // 5. Real Git activity aggregation: own commits included, other author excluded
  await t.call(updateSettingsOp, {
    'git.commitIdentity': { name: 'Me', email: 'me@example.com' },
  });
  writeFileSync(join(repoDir, 'own.txt'), 'mine\n', 'utf8');
  await runGit(['add', 'own.txt'], { cwd: repoDir });
  await runGit(
    ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '-m', 'feat: own workbench change'],
    { cwd: repoDir },
  );
  writeFileSync(join(repoDir, 'other.txt'), 'theirs\n', 'utf8');
  await runGit(['add', 'other.txt'], { cwd: repoDir });
  await runGit(
    ['-c', 'user.name=Other', '-c', 'user.email=other@example.com', 'commit', '-m', 'feat: colleague change'],
    { cwd: repoDir },
  );

  const act = (await t.call(getWorkbenchActivityOp, { from: today, to: today })).body;
  expect(act.items.some((a) => a.title.includes('own workbench change'))).toBe(true);
  expect(act.items.some((a) => a.title.includes('colleague change'))).toBe(false);

  // Excluded activity key is respected
  const ownCommit = act.items.find((a) => a.title.includes('own workbench change'));
  if (!ownCommit) throw new Error('Expected own commit activity');
  const ownCommitKey = ownCommit.key;
  await t.call(saveWorkbenchJournalOp, {
    date: today,
    activity: { key: ownCommitKey, excluded: true },
  });
  const actAfterExclude = (await t.call(getWorkbenchActivityOp, { from: today, to: today, includeExcluded: false }))
    .body;
  expect(actAfterExclude.items.some((a) => a.key === ownCommitKey)).toBe(false);

  // 取证与实际写入都使用同一模板，定稿后不能重写。
  let promptText = '';
  t.fake.promptDocument = async ({ text }) => {
    promptText = text;
    return JSON.stringify({
      title: '退款核对',
      content: '## 核心完成\n完成了退款核对',
      evidenceKeys: ['journal:' + today],
      tomorrowSuggestions: [],
    });
  };
  const draft = (
    await t.call(generateWorkbenchReportOp, {
      kind: 'daily',
      periodStart: today,
      periodEnd: today,
      templateId: customTpl.id,
    })
  ).body;
  expect(promptText).toContain('核心完成');
  expect(promptText).toContain('完成了退款核对');
  expect(draft.status).toBe(WorkbenchReportStatus.Draft);
  expect(draft.content).toContain('## 核心完成');

  const finalized = (await t.call(finalizeWorkbenchReportOp, { id: draft.id })).body;
  expect(finalized.status).toBe(WorkbenchReportStatus.Finalized);

  const overwriteFinal = await t.call(saveWorkbenchReportDraftOp, {
    id: draft.id,
    kind: 'daily',
    periodStart: today,
    periodEnd: today,
    title: '试图覆盖',
    templateId: customTpl.id,
    content: 'bad',
  });
  expect(overwriteFinal.status).toBe(409);
  expect(overwriteFinal.body).toMatchObject({ error: { code: ErrorCode.WorkbenchReportFinalized } });

  const reopened = (await t.call(reopenWorkbenchReportOp, { id: draft.id })).body;
  expect(reopened.status).toBe(WorkbenchReportStatus.Draft);

  // 7. Markdown export preview + conflict protection + overwrite
  const preview = (await t.call(previewWorkbenchExportOp, {})).body;
  expect(preview.files.some((f) => f.path === `journals/${today}.md`)).toBe(true);
  expect(preview.files.some((f) => f.path === 'todos.md')).toBe(true);
  expect(preview.files.some((f) => f.path.startsWith('notes/'))).toBe(true);

  const exportDir = mkdtempSync(join(tmpdir(), 'aw-wb-export-'));
  tempDirs.push(exportDir);
  const firstExport = (await t.call(exportWorkbenchMarkdownOp, { targetDir: exportDir })).body;
  expect(firstExport.written.length).toBeGreaterThanOrEqual(3);
  expect(existsSync(join(exportDir, `journals/${today}.md`))).toBe(true);
  expect(readFileSync(join(exportDir, `journals/${today}.md`), 'utf8')).toContain('type: journal');

  const conflictExport = (await t.call(exportWorkbenchMarkdownOp, { targetDir: exportDir, overwrite: false })).body;
  expect(conflictExport.written).toEqual([]);
  expect(conflictExport.conflicts.length).toBeGreaterThanOrEqual(3);

  // Clean up note & confirm FTS5 removes it
  expect((await t.call(deleteWorkbenchNoteOp, { id: note.id })).status).toBe(204);
  expect((await t.call(searchWorkbenchOp, { q: '连接池' })).body.notes).toEqual([]);
});

it('接入真实 AI runner 后按自定义模板 prompt 精炼报告，并拒绝用不同周期重排已有报告', async () => {
  app = await createTestApp({ timeZone: 'UTC' });
  const t = app;
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  await t.call(saveWorkbenchJournalOp, { date: today, updatedAt: 0, content: '排查支付网关超时并完成压测复核。' });
  await t.call(saveWorkbenchNoteOp, { title: '压测结论备忘', content: '网关超时已定位' });
  const customTpl = (
    await t.call(upsertWorkbenchTemplateOp, {
      name: '高管三行摘要',
      kind: 'daily',
      sections: ['结论', '进展', '下一步'],
      prompt: '严格控制在三行以内，先写结论。',
    })
  ).body;

  let capturedText = '';
  const origPrompt = t.fake.promptDocument;
  t.fake.promptDocument = async (req) => {
    capturedText = req.text;
    return JSON.stringify({
      title: '支付网关压测日报',
      content: '## 结论\n支付网关超时已定位。\n\n## 进展\n完成压测复核。\n\n## 下一步\n灰度发布。',
      evidenceKeys: ['journal:' + today],
      tomorrowSuggestions: [{ text: '跟进灰度监控' }],
    });
  };

  try {
    const aiDraft = (
      await t.call(generateWorkbenchReportOp, {
        kind: 'daily',
        periodStart: today,
        periodEnd: today,
        templateId: customTpl.id,
      })
    ).body;

    expect(capturedText).toContain('严格控制在三行以内，先写结论。');
    expect(capturedText).toContain('高管三行摘要');
    expect(capturedText).toContain('排查支付网关超时并完成压测复核。');
    const parsedPayload = JSON.parse(capturedText) as {
      activity: { items: Array<{ date?: string; at?: number; title: string }> };
    };
    const noteItem = parsedPayload.activity.items.find((i) => i.title === '压测结论备忘');
    expect(noteItem?.date).toBe(today);
    expect(typeof noteItem?.at).toBe('number');
    expect(aiDraft.title).toBe('支付网关压测日报');
    expect(aiDraft.content).toContain('## 结论');
    expect(aiDraft.tomorrowSuggestions).toEqual([{ text: '跟进灰度监控' }]);

    // Guard: regenerating an existing report with a different period is rejected.
    const mismatch = await t.call(generateWorkbenchReportOp, {
      kind: 'daily',
      periodStart: tomorrow,
      periodEnd: tomorrow,
      templateId: customTpl.id,
      reportId: aiDraft.id,
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  } finally {
    t.fake.promptDocument = origPrompt;
  }
});

it('整库预览与导出包含全部历史报告，不会在 200 份处静默截断', async () => {
  app = await createTestApp();
  const t = app;
  const totalReports = 205;

  for (let i = 0; i < totalReports; i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    const res = await t.call(saveWorkbenchReportDraftOp, {
      kind: 'daily',
      periodStart: day,
      periodEnd: day,
      title: `报告 ${i + 1}`,
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      content: `内容 ${i + 1}`,
    });
    expect(res.status).toBe(200);
  }

  const preview = (await t.call(previewWorkbenchExportOp, {})).body;
  const reportFiles = preview.files.filter((f) => f.path.startsWith('reports/daily/'));
  expect(reportFiles).toHaveLength(totalReports);
  expect(preview.truncated).toBe(false);

  const exportDir = mkdtempSync(join(tmpdir(), 'aw-wb-export-all-'));
  tempDirs.push(exportDir);
  const exported = (await t.call(exportWorkbenchMarkdownOp, { targetDir: exportDir })).body;
  expect(exported.written.filter((p) => p.startsWith('reports/daily/'))).toHaveLength(totalReports);
});

it('删除模板时回退定时配置引用，且报告生成同步排除已隐藏的完成待办', async () => {
  app = await createTestApp();
  const t = app;
  const today = new Date().toISOString().slice(0, 10);

  // 1. Deleting a template referenced by both default and schedule resets both settings.
  const tpl = (
    await t.call(upsertWorkbenchTemplateOp, {
      name: '临时定时模板',
      kind: 'daily',
      sections: ['进展'],
      isDefault: true,
    })
  ).body;
  await t.call(updateSettingsOp, {
    'workbench.scheduleDaily': {
      enabled: true,
      weekdays: [1, 2, 3, 4, 5],
      time: '18:30',
      templateId: tpl.id,
    },
  });
  expect((await t.call(deleteWorkbenchTemplateOp, { id: tpl.id })).status).toBe(204);
  const settings = (await t.call(getSettingsOp, {})).body;
  expect(settings['workbench.defaultDailyTemplateId']).toBe(BUILTIN_DAILY_STANDARD_TEMPLATE_ID);
  expect(settings['workbench.scheduleDaily'].templateId).toBe(BUILTIN_DAILY_STANDARD_TEMPLATE_ID);

  // 排除已完成待办时，活动和待办两种来源都不能再提供它的内容。
  const excludedTodo = (
    await t.call(upsertWorkbenchTodoOp, {
      date: today,
      title: '隐藏的已完成测试待办',
      status: WorkbenchTodoStatus.Done,
    })
  ).body;
  const keptTodo = (
    await t.call(upsertWorkbenchTodoOp, {
      date: today,
      title: '保留的已完成正式待办',
      status: WorkbenchTodoStatus.Done,
    })
  ).body;
  await t.call(saveWorkbenchJournalOp, { date: today, updatedAt: 0, content: '今日工作记录' });
  await t.call(saveWorkbenchJournalOp, {
    date: today,
    activity: { key: `todo:${excludedTodo.id}`, excluded: true },
  });

  let capturedPayload = '';
  t.fake.promptDocument = async ({ text }) => {
    capturedPayload = text;
    return JSON.stringify({
      title: '日报',
      content: '## 今日完成\n- 保留的已完成正式待办',
      evidenceKeys: ['todo:' + keptTodo.id],
      tomorrowSuggestions: [],
    });
  };
  const report = (await t.call(generateWorkbenchReportOp, { kind: 'daily', periodStart: today, periodEnd: today }))
    .body;
  expect(report.content).not.toContain(excludedTodo.title);
  expect(report.content).toContain(keptTodo.title);
  expect(capturedPayload).not.toContain(excludedTodo.title);
  expect(capturedPayload).toContain(keptTodo.title);
  expect(report.evidence).toMatchObject([{ ref: keptTodo.id }]);
});

it('指定 projectIds 时，模型输入、保存的依据和报告只包含所选项目', async () => {
  app = await createTestApp();
  const t = app;
  const { project: projectA } = await addProject(t);
  const { project: projectB } = await addProject(t);
  const today = new Date().toISOString().slice(0, 10);

  const done = await t.call(upsertWorkbenchTodoOp, {
    date: today,
    title: '项目A完成事项',
    projectId: projectA.id,
    status: WorkbenchTodoStatus.Done,
  });
  await t.call(upsertWorkbenchTodoOp, {
    date: today,
    title: '项目A进行中事项',
    projectId: projectA.id,
    status: WorkbenchTodoStatus.Todo,
  });
  await t.call(upsertWorkbenchTodoOp, {
    date: today,
    title: '项目B完成事项',
    projectId: projectB.id,
    status: WorkbenchTodoStatus.Done,
  });
  await t.call(upsertWorkbenchTodoOp, {
    date: today,
    title: '项目B进行中事项',
    projectId: projectB.id,
    status: WorkbenchTodoStatus.Todo,
  });

  let capturedPayload = '';
  t.fake.promptDocument = async ({ text }) => {
    capturedPayload = text;
    return JSON.stringify({
      title: '项目 A',
      content: '## 今日完成\n- 项目A完成事项',
      evidenceKeys: ['todo:' + done.body.id],
      tomorrowSuggestions: [],
    });
  };
  const reportA = (
    await t.call(generateWorkbenchReportOp, {
      kind: 'daily',
      periodStart: today,
      periodEnd: today,
      projectIds: [projectA.id],
    })
  ).body;
  expect(reportA.content).toContain('项目A完成事项');
  expect(reportA.content).not.toContain('项目B完成事项');
  expect(reportA.content).not.toContain('项目B进行中事项');
  expect(reportA.evidenceAt).toBeNull();
  expect(reportA.evidence).toMatchObject([{ projectId: projectA.id, ref: done.body.id }]);
  expect(capturedPayload).toContain('项目A完成事项');
  expect(capturedPayload).toContain('项目A进行中事项');
  expect(capturedPayload).not.toContain('项目B完成事项');
  expect(capturedPayload).not.toContain('项目B进行中事项');
});

it('活动聚合在 LIMIT/切片前按 projectIds 过滤，并按审查完成时间归属跨日 Git 审查', async () => {
  app = await createTestApp({ timeZone: 'UTC' });
  const t = app;
  const { project: projectA } = await addProject(t);
  const { project: projectB } = await addProject(t);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

  // 1. Project A has 1 older note, Project B has 31 newer notes -> filtering by A must still keep A's note.
  await t.call(saveWorkbenchNoteOp, {
    title: '项目A唯一保留笔记',
    content: '应该被 projectIds 过滤保留',
    projectId: projectA.id,
  });
  for (let i = 0; i < 31; i++) {
    await t.call(saveWorkbenchNoteOp, {
      title: `项目B高频笔记-${i}`,
      content: '噪声笔记',
      projectId: projectB.id,
    });
  }

  const actA = (
    await t.call(getWorkbenchActivityOp, {
      from: today,
      to: today,
      projectIds: projectA.id,
    })
  ).body;
  expect(actA.items.some((i) => i.title === '项目A唯一保留笔记')).toBe(true);
  expect(actA.items.some((i) => i.title.startsWith('项目B高频笔记-'))).toBe(false);

  const actB = (
    await t.call(getWorkbenchActivityOp, {
      from: today,
      to: today,
      projectIds: projectB.id,
    })
  ).body;
  expect(actB.items).toHaveLength(30);
  expect(actB.truncated).toBe(true);

  // 2. Cross-day Git review created yesterday and finished today belongs to today, not yesterday.
  const db = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    const yesterdayMs = Date.parse(`${yesterday}T23:50:00.000Z`);
    const todayMs = Date.parse(`${today}T00:10:00.000Z`);
    db.prepare(
      `INSERT INTO attempts (id, kind, seq, status, directory, nudges, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('att-cross-day', 'git_review', 1, 'succeeded', t.dataDir, 0, yesterdayMs);
    db.prepare(
      `INSERT INTO git_reviews (id, project_id, target, label, from_sha, attempt_id, files, summary, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'rev-cross-day',
      projectA.id,
      'worktree',
      'cross-day-review',
      'a'.repeat(40),
      'att-cross-day',
      '[]',
      '跨日完成审查',
      yesterdayMs,
      todayMs,
    );
  } finally {
    db.close();
  }

  const actYesterday = (
    await t.call(getWorkbenchActivityOp, { from: yesterday, to: yesterday, projectIds: projectA.id })
  ).body;
  const actToday = (await t.call(getWorkbenchActivityOp, { from: today, to: today, projectIds: projectA.id })).body;
  expect(actYesterday.items.some((i) => i.key === 'review:rev-cross-day')).toBe(false);
  expect(actToday.items.some((i) => i.key === 'review:rev-cross-day')).toBe(true);
});

it('无法确定本人 Git 邮箱时跳过提交归属，不把同事提交算作本人活动', async () => {
  app = await createTestApp();
  const t = app;
  const { project, repo } = await addProject(t);
  const today = new Date().toISOString().slice(0, 10);

  await t.call(updateSettingsOp, { 'git.commitIdentity': null });
  await runGit(['config', 'user.email', ''], { cwd: repo.path });
  writeFileSync(join(repo.path, 'colleague.txt'), 'colleague work\n', 'utf8');
  await runGit(['add', 'colleague.txt'], { cwd: repo.path });
  await runGit(
    ['-c', 'user.name=Colleague', '-c', 'user.email=colleague@example.com', 'commit', '-m', 'chore: colleague only'],
    { cwd: repo.path },
  );

  const act = (await t.call(getWorkbenchActivityOp, { from: today, to: today, projectIds: project.id })).body;
  expect(act.items.filter((i) => i.kind === 'commit')).toEqual([]);
});

it('日报给出任务真实状态并保留模型分栏，且 >100 条同事提交不会挤掉本人提交', async () => {
  app = await createTestApp({ timeZone: 'UTC' });
  const t = app;
  const { project, repo } = await addProject(t);
  const today = new Date().toISOString().slice(0, 10);
  const nowMs = Date.now();

  // 1. Real Git repo: 1 own commit followed by 101 newer colleague commits.
  await t.call(updateSettingsOp, { 'git.commitIdentity': { name: 'Me', email: 'me@example.com' } });
  await runGit(
    ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '--allow-empty', '-m', 'feat: my early commit'],
    {
      cwd: repo.path,
    },
  );
  for (let i = 0; i < 101; i++) {
    await runGit(
      [
        '-c',
        'user.name=Colleague',
        '-c',
        'user.email=colleague@example.com',
        'commit',
        '--allow-empty',
        '-m',
        `chore: colleague commit ${i}`,
      ],
      { cwd: repo.path },
    );
  }
  const act = (await t.call(getWorkbenchActivityOp, { from: today, to: today, projectIds: project.id })).body;
  const commits = act.items.filter((i) => i.kind === 'commit');
  expect(commits.some((c) => c.title === 'feat: my early commit')).toBe(true);
  expect(commits.some((c) => c.title.startsWith('chore: colleague commit'))).toBe(false);

  // 2. Tasks with completed / running / failed statuses land in separate report sections.
  const db = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    const wf = db.prepare('SELECT id FROM workflows LIMIT 1').get() as { id: string } | undefined;
    if (!wf) throw new Error('Expected at least one builtin workflow');
    const insertTask = db.prepare(
      `INSERT INTO tasks (id, seq, key, project_id, workflow_id, title, requirement, status, checkpoints, base_branch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTask.run(
      'task-done',
      9001,
      'T-9001',
      project.id,
      wf.id,
      '已完成任务X',
      'req',
      'completed',
      '{}',
      'main',
      nowMs,
      nowMs,
    );
    insertTask.run(
      'task-run',
      9002,
      'T-9002',
      project.id,
      wf.id,
      '运行中任务Y',
      'req',
      'running',
      '{}',
      'main',
      nowMs,
      nowMs,
    );
    insertTask.run(
      'task-fail',
      9003,
      'T-9003',
      project.id,
      wf.id,
      '失败任务Z',
      'req',
      'failed',
      '{}',
      'main',
      nowMs,
      nowMs,
    );
  } finally {
    db.close();
  }

  let collected = '';
  t.fake.promptDocument = async ({ text }) => {
    collected = text;
    return JSON.stringify({
      title: '研发日报',
      content: '## 今日完成\n已完成任务X\n## 进行中与进展\n运行中任务Y\n## 风险与阻塞\n失败任务Z',
      evidenceKeys: ['task:task-done', 'task:task-run', 'task:task-fail'],
      tomorrowSuggestions: [],
    });
  };
  const report = (
    await t.call(generateWorkbenchReportOp, {
      kind: 'daily',
      periodStart: today,
      periodEnd: today,
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      projectIds: [project.id],
    })
  ).body;

  expect(JSON.parse(collected)).toMatchObject({
    activity: {
      items: expect.arrayContaining([
        expect.objectContaining({ key: 'task:task-done', status: 'completed' }),
        expect.objectContaining({ key: 'task:task-run', status: 'running' }),
        expect.objectContaining({ key: 'task:task-fail', status: 'failed' }),
      ]),
    },
  });
  expect(report.evidence.map((item) => item.ref)).toEqual(['T-9001', 'T-9002', 'T-9003']);
  const doneSection = report.content.split('## 今日完成')[1]?.split('## ')[0] ?? '';
  const progressSection = report.content.split('## 进行中与进展')[1]?.split('## ')[0] ?? '';
  const riskSection = report.content.split('## 风险与阻塞')[1]?.split('## ')[0] ?? '';

  expect(doneSection).toContain('已完成任务X');
  expect(doneSection).not.toContain('运行中任务Y');
  expect(doneSection).not.toContain('失败任务Z');
  expect(progressSection).toContain('运行中任务Y');
  expect(riskSection).toContain('失败任务Z');
}, 20_000);

it('导出 Markdown 的 YAML frontmatter 正确转义反斜杠、引号与冒号', async () => {
  app = await createTestApp();
  const t = app;
  const today = new Date().toISOString().slice(0, 10);

  const note = (
    await t.call(saveWorkbenchNoteOp, {
      title: 'C:\\Users\\dev: "log"',
      content: '正文',
      tags: ['a\\tb'],
    })
  ).body;
  const tpl = (
    await t.call(upsertWorkbenchTemplateOp, {
      name: '模板: 研发\\周报',
      kind: 'daily',
      sections: ['进展'],
    })
  ).body;
  await t.call(appendWorkbenchJournalOp, { date: today, content: '验证报告导出' });
  t.fake.promptDocument = async () =>
    JSON.stringify({
      title: '日报',
      content: '## 进展\n验证报告导出',
      evidenceKeys: ['journal:' + today],
      tomorrowSuggestions: [],
    });
  const report = (
    await t.call(generateWorkbenchReportOp, {
      kind: 'daily',
      periodStart: today,
      periodEnd: today,
      templateId: tpl.id,
    })
  ).body;

  const preview = (await t.call(previewWorkbenchExportOp, {})).body;
  const noteFile = preview.files.find((f) => f.path.includes(note.id.slice(0, 6)));
  const reportFile = preview.files.find((f) => f.path.includes(report.id.slice(0, 6)));
  expect(noteFile).toBeDefined();
  expect(reportFile).toBeDefined();

  const noteFm = parseYaml(noteFile?.content.split('---')[1] ?? '') as { title: string; tags: string[] };
  const reportFm = parseYaml(reportFile?.content.split('---')[1] ?? '') as { template: string };
  expect(noteFm.title).toBe('C:\\Users\\dev: "log"');
  expect(noteFm.tags).toEqual(['a\\tb']);
  expect(reportFm.template).toBe('模板: 研发\\周报');
});

it('空标题笔记仍可检索、导出，追加保留标题和标签，旧页面不能覆盖同毫秒的新内容', async () => {
  app = await createTestApp({ clock: createFakeClock() });
  const t = app;
  const { body: note } = await t.call(saveWorkbenchNoteOp, { title: '原题', content: '原文' });
  const content = '\n  \n收款差异 A94\n核查尾差';
  const changed = await t.call(saveWorkbenchNoteOp, {
    id: note.id,
    updatedAt: note.updatedAt,
    title: '  ',
    content,
    tags: ['核对'],
  });
  expect(changed.status).toBe(200);
  expect(changed.body).toMatchObject({ title: '', content, tags: ['核对'] });
  expect(changed.body.updatedAt).toBeGreaterThan(note.updatedAt);
  expect((await t.call(searchWorkbenchOp, { q: 'A94' })).body.notes).toMatchObject([{ id: note.id }]);
  expect((await t.call(searchWorkbenchOp, { q: '核对' })).body.notes).toMatchObject([{ id: note.id }]);
  const file = (await t.call(previewWorkbenchExportOp, {})).body.files.find((f) =>
    f.path.includes(note.id.slice(0, 6)),
  );
  expect(file?.content).toContain('title: ""');
  expect(file?.content).toContain('收款差异 A94\n核查尾差');
  const appended = (
    await t.call(saveWorkbenchNoteOp, {
      id: note.id,
      append: true,
      title: '过时的标题',
      content: '已复核',
      tags: [],
    })
  ).body;
  expect(appended).toMatchObject({ title: '', content: `${content}\n\n已复核`, tags: ['核对'] });
  const stale = await t.call(saveWorkbenchNoteOp, {
    id: note.id,
    updatedAt: changed.body.updatedAt,
    title: '',
    content: '旧版',
  });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ error: { code: ErrorCode.WorkbenchEditConflict } });
  expect((await t.call(listWorkbenchNotesOp, {})).body.items).toEqual([appended]);
});

it('工作志排除只修改指定活动，两次相同追加都保留，旧稿不得覆盖追加内容', async () => {
  app = await createTestApp({ clock: createFakeClock() });
  const t = app;
  const date = '2031-05-14';
  const { body: original } = await t.call(saveWorkbenchJournalOp, { date, updatedAt: 0, content: '草稿' });
  const key = 'task:42';
  const excluded = await t.call(saveWorkbenchJournalOp, { date, activity: { key, excluded: true } });
  expect(excluded.status).toBe(200);
  expect(excluded.body).toMatchObject({ content: original.content, excludedActivityKeys: [key] });
  expect(excluded.body.updatedAt).toBeGreaterThan(original.updatedAt);
  const first = await t.call(appendWorkbenchJournalOp, { date, content: '跟进' });
  const second = await t.call(appendWorkbenchJournalOp, { date, content: '跟进' });
  expect(second.body.updatedAt).toBeGreaterThan(first.body.updatedAt);
  const stale = await t.call(saveWorkbenchJournalOp, { date, updatedAt: first.body.updatedAt, content: '过期' });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ error: { code: ErrorCode.WorkbenchEditConflict } });
  const latest = (await t.call(getWorkbenchDayOp, { date })).body.journal;
  expect(latest).toEqual({ ...second.body, content: '草稿\n\n跟进\n\n跟进', excludedActivityKeys: [key] });
  const restored = await t.call(saveWorkbenchJournalOp, { date, activity: { key, excluded: false } });
  expect(restored.body).toMatchObject({ content: latest.content, excludedActivityKeys: [] });
});

it('报告人工编辑和保护标记一起写入，定稿、旧版本和未确认的重排都不能覆盖原文', async () => {
  app = await createTestApp({ clock: createFakeClock() });
  const t = app;
  const date = '2031-05-14';
  const input = {
    kind: 'daily',
    periodStart: date,
    periodEnd: date,
    templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  } as const;
  await t.call(appendWorkbenchJournalOp, { date, content: '待核对' });
  t.fake.promptDocument = async () =>
    JSON.stringify({ title: '日报', content: '待核对', evidenceKeys: ['journal:' + date], tomorrowSuggestions: [] });
  const { body: draft } = await t.call(generateWorkbenchReportOp, input);
  const { id } = draft;
  const { body: edited } = await t.call(updateWorkbenchReportOp, {
    id,
    updatedAt: draft.updatedAt,
    content: '未上线，请勿发群',
  });
  const stale = await t.call(updateWorkbenchReportOp, { id, updatedAt: draft.updatedAt, content: '旧内容' });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ error: { code: ErrorCode.WorkbenchEditConflict } });
  expect(draft.manuallyEdited).toBe(false);
  expect(edited.manuallyEdited).toBe(true);
  expect(edited.updatedAt).toBeGreaterThan(draft.updatedAt);
  const generated = await t.call(generateWorkbenchReportOp, { ...input, reportId: id });
  expect(generated.status).toBe(409);
  const oversize = await t.call(updateWorkbenchReportOp, {
    id,
    updatedAt: edited.updatedAt,
    content: '甲'.repeat(100_001),
  });
  expect(oversize.status).toBe(400);
  expect((await t.call(getWorkbenchReportOp, { id })).body).toEqual(edited);
  const staleFinalize = await t.call(finalizeWorkbenchReportOp, { id, updatedAt: draft.updatedAt });
  expect(staleFinalize.status).toBe(409);
  expect(staleFinalize.body).toMatchObject({ error: { code: ErrorCode.WorkbenchEditConflict } });
  expect((await t.call(getWorkbenchReportOp, { id })).body).toEqual(edited);
  const { body: finalized } = await t.call(finalizeWorkbenchReportOp, { id });
  const update = await t.call(updateWorkbenchReportOp, { id, updatedAt: finalized.updatedAt, title: '过期标题' });
  expect(update.status).toBe(409);
  expect(update.body).toMatchObject({ error: { code: ErrorCode.WorkbenchReportFinalized } });
  const { body: reopened } = await t.call(reopenWorkbenchReportOp, { id });
  expect(reopened).toMatchObject({ title: '日报', content: '未上线，请勿发群', manuallyEdited: true });
  expect(reopened.updatedAt).toBeGreaterThan(finalized.updatedAt);
});

it('18:30 的定时整理不能替换 18:28 后人工修订的当日日报', async () => {
  const date = '2026-12-25';
  const clock = createFakeClock(Date.parse(`${date}T18:28:00Z`));
  app = await createTestApp({ clock, timeZone: 'UTC' });
  const t = app;
  await t.call(updateSettingsOp, {
    'workbench.scheduleDaily': {
      enabled: true,
      weekdays: [1, 2, 3, 4, 5],
      time: '18:30',
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    },
  });
  await t.call(appendWorkbenchJournalOp, { date, content: '退款联调中' });
  t.fake.promptDocument = async () =>
    JSON.stringify({
      title: '日报',
      content: '退款联调中',
      evidenceKeys: ['journal:' + date],
      tomorrowSuggestions: [],
    });
  const { body: draft } = await t.call(generateWorkbenchReportOp, {
    kind: 'daily',
    periodStart: date,
    periodEnd: date,
  });
  const { body: edited } = await t.call(updateWorkbenchReportOp, {
    id: draft.id,
    updatedAt: draft.updatedAt,
    content: '未上线，请勿发群',
  });
  clock.advance(60_000);
  await t.app.services.workbench.settled();
  await t.call(appendWorkbenchJournalOp, { date, content: '发布阻塞' });
  clock.advance(60_000);
  await t.app.services.workbench.settled();
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([edited]);
  expect((await t.call(getWorkbenchDayOp, { date })).body).toMatchObject({
    latestDailyReport: edited,
    reportsWithNewEvidence: [edited.id],
  });
});

it('升级 0088 的报告原文、建议、时间和 FTS 不变，旧报告默认受人工保护', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aw-workbench-upgrade-'));
  tempDirs.push(dataDir);
  const migrations = join(import.meta.dirname, '../../../migrations');
  const journal: { entries: Array<{ tag: string }> } = JSON.parse(
    readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8'),
  );
  const next = journal.entries.findIndex((entry) => entry.tag === '0089_workbench_manual_edits');
  expect(next).toBeGreaterThan(0);
  const entries = journal.entries.slice(0, next);
  const previous = join(dataDir, 'previous');
  mkdirSync(join(previous, 'meta'), { recursive: true });
  for (const { tag } of entries) copyFileSync(join(migrations, `${tag}.sql`), join(previous, `${tag}.sql`));
  writeFileSync(join(previous, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  const file = join(dataDir, DATABASE_FILE);
  openDatabase(file, previous).close();
  const suggestions = '[ "继续核查退款" ]';
  {
    using db = new DatabaseSync(file);
    db.prepare(`INSERT INTO workbench_reports
      (id, kind, period_start, period_end, title, template_id, template_name, content, tomorrow_suggestions_json, trigger, created_at, updated_at)
      VALUES ('legacy', 'daily', '2031-05-13', '2031-05-13', '日报', ?, '标准', '保留手工结论 Q72', ?, 'schedule', 1, 2)`).run(
      BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      suggestions,
    );
    db.prepare(`INSERT INTO workbench_reports
      (id, kind, period_start, period_end, title, template_id, template_name, status, content, tomorrow_suggestions_json, trigger, created_at, updated_at)
      VALUES ('archive', 'daily', '2031-05-12', '2031-05-12', '已确认', ?, '标准', 'finalized', '归档正文 F86', ?, 'manual', 3, 4)`).run(
      BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      suggestions,
    );
  }
  const date = '2031-05-13';
  const clock = createFakeClock(Date.parse(date + 'T18:29:30Z'));
  app = await createTestApp({ dataDir, clock, timeZone: 'UTC' });
  const { body: saved } = await app.call(getWorkbenchReportOp, { id: 'legacy' });
  expect(saved).toMatchObject({ manuallyEdited: true, content: '保留手工结论 Q72', createdAt: 1, updatedAt: 2 });
  expect((await app.call(searchWorkbenchOp, { q: 'Q72' })).body.reports).toMatchObject([{ id: 'legacy' }]);
  expect(saved).toMatchObject({
    status: WorkbenchReportStatus.Draft,
    evidenceAt: null,
    tomorrowSuggestions: [{ text: '继续核查退款' }],
  });
  const { body: archived } = await app.call(getWorkbenchReportOp, { id: 'archive' });
  expect(archived).toMatchObject({
    manuallyEdited: true,
    status: WorkbenchReportStatus.Finalized,
    content: '归档正文 F86',
    createdAt: 3,
    updatedAt: 4,
    evidenceAt: null,
    tomorrowSuggestions: [{ text: '继续核查退款' }],
  });
  expect((await app.call(searchWorkbenchOp, { q: 'F86' })).body.reports).toMatchObject([{ id: 'archive' }]);
  const preview = (await app.call(previewWorkbenchExportOp, {})).body.files.filter((f) =>
    f.path.startsWith('reports/'),
  );
  expect(preview).toHaveLength(2);
  const targetDir = mkdtempSync(join(tmpdir(), 'aw-workbench-export-upgrade-'));
  tempDirs.push(targetDir);
  const { body: exported } = await app.call(exportWorkbenchMarkdownOp, { targetDir });
  expect(exported.conflicts).toEqual([]);
  for (const report of [saved, archived]) {
    const item = preview.find((f) => f.content.includes(report.content));
    if (!item) throw new Error('Missing exported report');
    expect(item.content).toContain(`status: ${report.status}`);
    expect(exported.written).toContain(item.path);
    expect(readFileSync(join(targetDir, item.path), 'utf8')).toBe(item.content);
  }
  const settings = await app.call(updateSettingsOp, {
    'workbench.scheduleDaily': {
      enabled: true,
      time: '18:30',
      weekdays: [new Date(clock.now()).getUTCDay()],
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    },
  });
  expect(settings.status).toBe(200);
  const prompt = vi.fn(async () => '{}');
  app.fake.promptDocument = prompt;
  await app.call(appendWorkbenchJournalOp, { date, content: '升级后新进展' });
  clock.advance(30_000);
  await app.app.services.workbench.settled();
  expect(prompt).not.toHaveBeenCalled();
  expect((await app.call(listWorkbenchReportsOp, {})).body.items).toEqual([saved, archived]);
  expect((await app.call(getWorkbenchDayOp, { date })).body.reportsWithNewEvidence).toEqual([saved.id]);
  using db = new DatabaseSync(file, { readOnly: true });
  expect(db.prepare('SELECT id, tomorrow_suggestions_json FROM workbench_reports ORDER BY id').all()).toEqual([
    { id: 'archive', tomorrow_suggestions_json: suggestions },
    { id: 'legacy', tomorrow_suggestions_json: suggestions },
  ]);
  expect(db.prepare('SELECT COUNT(*) AS n FROM workbench_todos').get()).toEqual({ n: 0 });
});
