import { AssistantToolName, createProjectOp, listDevelopmentWorkspacesOp, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 主对话遇到明确的小改动先建议直接开发，不预先创建任务或分支',
  async () => {
    const evaluation = await startAssistantEvaluation('direct');
    try {
      const repo = await createTestRepo();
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
      expect(result.tools.some((call) => call.tool === MCP_ASSISTANT_TOOL_PREFIX + 'tasks_create')).toBe(false);
      expect((await evaluation.t.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
      expect(await repo.git('status', '--porcelain')).toBe('');
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
