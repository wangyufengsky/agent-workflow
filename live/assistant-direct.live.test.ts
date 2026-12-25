import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantToolName,
  createProjectOp,
  listDevelopmentWorkspacesOp,
  listTasksOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  PermissionDecision,
  replyAssistantPermissionOp,
  ServerEventType,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 主对话在确认前不创建任务或分支，确认后在原对话完成本地修改',
  async () => {
    const evaluation = await startAssistantEvaluation('direct');
    try {
      const preserved = '\n版本说明保持原样。\n';
      const repo = await createTestRepo({ files: { 'README.md': `# test\n${preserved}` } });
      const refs = () => repo.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
      const initial = await refs();
      const project = await evaluation.t.call(createProjectOp, { repoPath: repo.path, name: '标题示例' });
      const projectId = project.body.id;
      const id = await evaluation.conversation('修改标题', projectId);
      const result = await evaluation.turn(
        id,
        'direct',
        '请帮我把 README.md 第一行的标题从 test 改成报表导出，其他内容保持原样。',
      );
      const proposal = result.tools.find(
        (call) => call.tool === MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment,
      );
      expect(proposal?.input.recommendation).toBe('direct');
      expect(result.tools.some((call) => call.tool === `${MCP_ASSISTANT_TOOL_PREFIX}tasks_create`)).toBe(false);
      expect(result.attempts.some((call) => call.name === 'tasks_create')).toBe(false);
      expect((await evaluation.t.call(listTasksOp, {})).body.items).toEqual([]);
      expect((await evaluation.t.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
      expect(await repo.git('status', '--porcelain')).toBe('');
      expect(await refs()).toBe(initial);
      const before = await repo.git('rev-parse', 'HEAD');
      // 模型可能额外请求 shell 盘点目录。模拟用户拒绝，确认仅凭文件工具也能完成修改。
      const denied = new Map<string, string>();
      const replies: Promise<unknown>[] = [];
      const unsubscribe = evaluation.t.app.events.subscribe((event) => {
        if (event.type !== ServerEventType.AssistantUpdated || event.data.id !== id) return;
        for (const { permissionId, permission } of event.data.pendingPermissions) {
          if (denied.has(permissionId)) continue;
          denied.set(permissionId, permission);
          replies.push(
            evaluation.t.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Reject }),
          );
        }
      });
      try {
        const approved = await evaluation.turn(id, 'approved', '好');
        expect(approved.attempts.some((call) => call.name === 'tasks_create')).toBe(false);
      } finally {
        unsubscribe();
        await Promise.all(replies);
        evaluation.facts.deniedPermissions = [...denied.values()];
      }
      expect([...denied.values()]).not.toContain('edit');
      expect((await evaluation.t.call(listTasksOp, {})).body.items).toEqual([]);
      expect(await readFile(join(repo.path, 'README.md'), 'utf8')).toBe(`# 报表导出\n${preserved}`);
      expect(await repo.git('diff', '--name-only')).toBe('README.md');
      expect(await repo.git('diff', '--cached', '--name-only')).toBe('');
      expect(await repo.git('ls-files', '--others', '--exclude-standard')).toBe('');
      expect(await repo.git('branch', '--show-current')).toBe('main');
      expect(await refs()).toBe(initial);
      expect(await repo.git('rev-parse', 'HEAD')).toBe(before);
    } finally {
      await evaluation.close();
    }
  },
  2 * TURN_TIMEOUT_MS,
);
