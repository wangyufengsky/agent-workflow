import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARTIFACT_WORKFLOW_KEY,
  AttemptStatus,
  createSkillOp,
  ErrorCode,
  InboxKind,
  PermissionDecision,
  PermissionMode,
  resolveInboxOp,
  ServerEventType,
  setProjectSkillBindingOp,
  startTaskOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, inboxOpens } from '../../../test/helpers/tasks.ts';

let t: TestApp;

beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => t.close());

async function runningTask(mode: PermissionMode) {
  const { project, repo } = await addProject(t, { files: { 'input.txt': 'project' } });
  const input = { name: 'task-report', action: 'run' as const, path: 'report.cjs', interpreter: 'node' };
  const { body: skill } = await t.call(createSkillOp, {
    source: '---\nname: task-report\ndescription: Task report\n---\nRead the input and write the report.',
    files: [
      {
        path: input.path,
        data: Buffer.from(`
        const fs = require('node:fs'), { join } = require('node:path');
        const value = fs.readFileSync(join(process.env.AW_WORK_DIR, 'input.txt'), 'utf8');
        fs.writeFileSync(join(process.env.AW_OUTPUT_DIR, 'report.txt'), value);
        console.log(value);
      `).toString('base64'),
      },
    ],
  });
  await t.call(setProjectSkillBindingOp, {
    projectId: project.id,
    workflowKey: ARTIFACT_WORKFLOW_KEY,
    skillIds: [skill.id],
  });
  const task = await createTask(t, {
    projectId: project.id,
    workflow: ARTIFACT_WORKFLOW_KEY,
    start: false,
    checkpoints: { accept_each_node: true },
  });
  t.app.services.tasks.setPermissionMode(task.id, mode);
  const marker = '准备生成报告';
  t.fake.enqueue(script().text(marker).hang(), { title: '生成首版产物' });
  const started = waitForEvent(t.app.events, ServerEventType.AttemptTranscript, ({ entries }) =>
    entries.some((entry) => entry.kind === TranscriptEntryKind.Text && entry.data.text === marker),
  );
  await t.call(startTaskOp, { id: task.id });
  const { attemptId } = await started;
  const { directory } = t.app.services.attempts.get(attemptId);
  writeFileSync(join(directory, 'input.txt'), 'task');
  return {
    directory,
    repo,
    attemptId,
    changeMode: (permissionMode: PermissionMode) => t.app.services.tasks.setPermissionMode(task.id, permissionMode),
    run: () => t.app.services.attempts.useSkill(attemptId, input),
  };
}

it('完全访问的任务准备脚本期间同路径换目录，原件与替代目录都没有收到报告', async () => {
  const { directory, repo, run } = await runningTask(PermissionMode.Full);
  const original = `${directory}-original`;
  const result = run();
  // 在本次调用的同步检查后、异步准备包副本完成前更换目录。
  renameSync(directory, original);
  mkdirSync(directory);
  writeFileSync(join(directory, 'input.txt'), 'replacement');
  await expect(result).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  for (const dir of [repo.path, original, directory]) expect(existsSync(join(dir, 'report.txt'))).toBe(false);
});

it('复制期间撤销完全访问则不启动，重新申请、批准并记住后只在任务检出生成报告', async () => {
  const { directory, repo, changeMode, run } = await runningTask(PermissionMode.Full);
  const result = run();
  changeMode(PermissionMode.Ask);
  await expect(result).rejects.toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  const report = join(directory, 'report.txt');
  expect(existsSync(report)).toBe(false);

  const approval = inboxOpens(t, InboxKind.Permission);
  const next = run();
  const { item } = await approval;
  changeMode(PermissionMode.Assisted);
  expect(
    (await t.call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Always } })).status,
  ).toBe(200);
  expect(await next).toMatchObject({ outputDirectory: directory, stdout: 'task' });
  expect(readFileSync(report, 'utf8')).toBe('task');
  writeFileSync(join(directory, 'input.txt'), 'second');
  expect(await run()).toMatchObject({ stdout: 'second' });
  expect(readFileSync(report, 'utf8')).toBe('second');
  expect(existsSync(join(repo.path, 'report.txt'))).toBe(false);
});

it('人工等待期间换分支不能批准任务脚本，仍能拒绝原请求', async () => {
  const { directory, repo, run } = await runningTask(PermissionMode.Ask);
  const approval = inboxOpens(t, InboxKind.Permission);
  const result = run();
  const { item } = await approval;
  await repo.git('-C', directory, 'switch', '-c', 'unrelated');
  const decide = (decision: PermissionDecision) => t.call(resolveInboxOp, { id: item.id, response: { decision } });
  expect((await decide(PermissionDecision.Always)).raw.json()).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  const refused = expect(result).rejects.toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect((await decide(PermissionDecision.Reject)).status).toBe(200);
  await refused;
  for (const dir of [repo.path, directory]) expect(existsSync(join(dir, 'report.txt'))).toBe(false);
});

it('并行提交结果先完成时，已结束的任务尝试不能启动仍在准备的脚本', async () => {
  const { directory, repo, attemptId, run } = await runningTask(PermissionMode.Full);
  const { attempts, tasks } = t.app.services;
  const attempt = attempts.get(attemptId);
  await tasks.artifacts.writeText(attempt, '报告.md', '已完成');
  const result = run();
  await tasks.submitResult(attempt, { summary: '报告完成' });
  expect(attempts.get(attemptId).status).toBe(AttemptStatus.Succeeded);
  await expect(result).rejects.toMatchObject({ code: ErrorCode.McpAttemptUnresolved });
  for (const dir of [repo.path, directory]) expect(existsSync(join(dir, 'report.txt'))).toBe(false);
});
