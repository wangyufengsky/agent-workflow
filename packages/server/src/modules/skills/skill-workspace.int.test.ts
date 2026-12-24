import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AssistantPage,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});

const marker = 'script-ran.txt';
const output = 'report.txt';
const name = 'workspace-check';
const path = 'scripts/check.cjs';

async function createSkill() {
  const { body: skill } = await t.call(createSkillOp, {
    source: `---\nname: ${name}\ndescription: Test workspace access\n---\nWrite a report.`,
    files: [
      {
        path,
        data: Buffer.from(`
        const fs = require('node:fs'), { join } = require('node:path');
        fs.writeFileSync(join(process.env.AW_WORK_DIR, '${marker}'), 'started');
        fs.writeFileSync(join(process.env.AW_OUTPUT_DIR, '${output}'), 'generated');
        const wait = join(process.env.AW_WORK_DIR, 'hold');
        if (fs.existsSync(wait)) {
          const timeout = setTimeout(() => process.exit(2), 15000);
          const timer = setInterval(() => {
            if (fs.existsSync(wait)) return;
            clearTimeout(timeout);
            clearInterval(timer);
          }, 25);
        }
      `).toString('base64'),
      },
    ],
  });
  return skill.id;
}

async function approval(id: string, existingSkill?: string) {
  const skillId = existingSkill ?? (await createSkill());
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, { name, path, interpreter: 'node', action: 'run' }));
  const pending = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.length === 1,
  );
  const request = await t.call(sendAssistantMessageOp, {
    id,
    context: { page: AssistantPage.Home, params: {} },
    text: '检查工作区',
    skillIds: [skillId],
  });
  expect(request.status, request.raw.body).toBe(200);
  const permission = (await pending).pendingPermissions[0];
  if (!permission) throw new Error('Missing script approval');
  return async (reply: PermissionDecision = PermissionDecision.Once) => {
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    await t.call(replyAssistantPermissionOp, {
      id,
      permissionId: permission.permissionId,
      reply,
    });
    await done;
    return t.fake.toolCalls.at(-1)?.result;
  };
}

async function isolated() {
  const { project, repo } = await addProject(t, { files: { 'demo.txt': 'main' } });
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Isolated,
    agentId: DevelopmentRole.Build,
    permissionMode: PermissionMode.Ask,
  });
  if (!workspace) throw new Error('Missing isolated workspace');
  const skill = await createSkill();
  const approve = await approval(id, skill);
  const git = (...args: string[]) => repo.git('-C', workspace.directory, ...args);
  return {
    id,
    main: repo.path,
    dir: workspace.directory,
    files: t.app.services.assistant.filesDir(id),
    approve,
    git,
    skill,
  };
}

it('审批期间切换隔离工作树分支时不执行脚本，切回后也不能复用失效的总是允许', async () => {
  const { id, main, dir, files, approve, git, skill } = await isolated();
  await git('switch', '-c', 'unrelated');
  writeFileSync(join(dir, 'demo.txt'), '用户草稿');
  const result = await approve(PermissionDecision.Always);
  expect([dir, main, files].flatMap((root) => [marker, output].filter((file) => existsSync(join(root, file))))).toEqual(
    [],
  );
  expect(readFileSync(join(dir, 'demo.txt'), 'utf8')).toBe('用户草稿');
  expect(result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  expect(
    t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.PermissionReply),
  ).toMatchObject([{ data: { reply: PermissionDecision.Reject } }]);
  await git('switch', '-');
  const again = await approval(id, skill);
  expect(await again(PermissionDecision.Reject)).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
});

it('批准前工作树出现未受信配置，脚本不在任何目录启动', async () => {
  const { dir, files, main, approve } = await isolated();
  writeFileSync(join(dir, 'opencode.json'), '{}');
  const result = await approve();
  expect([existsSync(join(dir, marker)), existsSync(join(main, marker)), existsSync(join(files, output))]).toEqual([
    false,
    false,
    false,
  ]);
  expect(result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
});

it.each(['工作树', '会话产物'])('批准前同名目录被替换，脚本不得写入新旧目录或主仓库（%s）', async (kind) => {
  const { dir, files, main, approve } = await isolated();
  const target = kind === '工作树' ? dir : files;
  const original = `${target}-original`;
  renameSync(target, original);
  mkdirSync(target);
  try {
    const result = await approve();
    for (const root of [original, dir, files, main]) {
      expect(existsSync(join(root, marker))).toBe(false);
      expect(existsSync(join(root, output))).toBe(false);
    }
    expect(result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  } finally {
    renameSync(target, `${target}-replacement`);
    renameSync(original, target);
  }
});

it('仍是原工作树时可正常修改，输入和产物各归其位', async () => {
  const { dir, files, main, approve } = await isolated();
  writeFileSync(join(dir, 'demo.txt'), 'working');
  expect(await approve()).toMatchObject({ outputDirectory: files });
  expect(readFileSync(join(dir, marker), 'utf8')).toBe('started');
  expect(readFileSync(join(files, output), 'utf8')).toBe('generated');
  expect(readFileSync(join(main, 'demo.txt'), 'utf8')).toBe('main');
  expect(existsSync(join(main, marker))).toBe(false);
  expect(existsSync(join(dir, output))).toBe(false);
});

it('普通会话在脚本审批期间收紧权限档位，旧请求失效', async () => {
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Assisted });
  const skill = await createSkill();
  const approve = await approval(id, skill);
  const changed = await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
  expect(changed.status, changed.raw.body).toBe(200);
  expect(await approve(PermissionDecision.Always)).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  const again = await approval(id, skill);
  expect(await again(PermissionDecision.Reject)).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(existsSync(join(t.app.services.assistant.filesDir(id), marker))).toBe(false);
});

it('总是允许只在原会话产物目录有效，重新创建的同名目录需要新审批', async () => {
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const skill = await createSkill();
  const approve = await approval(id, skill);
  const dir = t.app.services.assistant.filesDir(id);
  expect(await approve(PermissionDecision.Always)).toMatchObject({ outputDirectory: dir });
  renameSync(dir, `${dir}-original`);
  mkdirSync(dir);
  const again = await approval(id, skill);
  expect(await again(PermissionDecision.Reject)).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(existsSync(join(dir, marker))).toBe(false);
  expect(readFileSync(join(`${dir}-original`, marker), 'utf8')).toBe('started');
});

it('审批期间启动的终端阻止可写脚本占用，不能在其他目录重试', async () => {
  const { id, dir, files, main, approve } = await isolated();
  const terminal = await t.call(createAssistantTerminalOp, { id });
  expect(terminal.status, terminal.raw.body).toBe(201);
  try {
    expect(await approve()).toMatchObject({ code: ErrorCode.AssistantWorkspaceBusy });
    expect(existsSync(join(dir, marker))).toBe(false);
    expect(existsSync(join(main, marker))).toBe(false);
    expect(existsSync(join(files, output))).toBe(false);
  } finally {
    await t.call(closeAssistantTerminalOp, { id, terminalId: terminal.body.id });
  }
});

it('脚本复用本轮持有者，进程真正退出前不能交出写权或开启终端', async () => {
  const { id, dir, approve } = await isolated();
  const { writes } = t.app.services.assistant.development;
  writeFileSync(join(dir, 'hold'), '');
  const result = approve();
  try {
    await vi.waitFor(() => expect(existsSync(join(dir, marker))).toBe(true), { timeout: 5000 });
    expect(writes.executing(dir)).toBe(true);
    writes.release(id);
    expect(writes.holder(dir)).toBe(id);
    const terminal = await t.call(createAssistantTerminalOp, { id });
    expect(terminal.raw.json().error.code).toBe(ErrorCode.AssistantWorkspaceBusy);
  } finally {
    renameSync(join(dir, 'hold'), join(dir, 'released'));
    await result;
  }
  expect(await result).toMatchObject({ name });
  expect(writes.holder(dir)).toBeUndefined();
});

it('只读角色可读固定包资源，不能执行脚本，也不需 Git 写权', async () => {
  const { project } = await addProject(t);
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Readonly,
  });
  if (!workspace) throw new Error('Missing workspace');
  const skillId = await createSkill();
  t.fake.enqueue(
    script()
      .callAppTool(McpToolName.UserSkill, { name, action: 'load' })
      .callAppTool(McpToolName.UserSkill, { name, action: 'read', path })
      .callAppTool(McpToolName.UserSkill, { name, path, interpreter: 'node', action: 'run' }),
  );
  const release = t.app.services.assistant.development.acquireWrite(workspace.directory);
  try {
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const request = await t.call(sendAssistantMessageOp, {
      id,
      context: { page: AssistantPage.Home, params: {} },
      text: '读取包内脚本',
      skillIds: [skillId],
    });
    expect(request.status, request.raw.body).toBe(200);
    await done;
    expect(t.fake.toolCalls.map((call) => call.result)).toMatchObject([
      { name, version: 1 },
      { name, content: expect.stringContaining('AW_WORK_DIR') },
      { code: ErrorCode.McpToolNotAllowed },
    ]);
    expect(existsSync(join(workspace.directory, marker))).toBe(false);
  } finally {
    release();
  }
});
