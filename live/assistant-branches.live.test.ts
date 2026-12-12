import { randomBytes } from 'node:crypto';
import { createProjectOp, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 在普通项目对话里查找本地分支，不修改仓库或要求切换界面',
  async () => {
    const evaluation = await startAssistantEvaluation('branches');
    try {
      const repo = await createTestRepo();
      const name = 'reconcile-' + randomBytes(6).toString('hex');
      await repo.git('branch', name);
      const project = await evaluation.t.call(createProjectOp, { repoPath: repo.path, name: '订单核对' });
      expect(project.status).toBe(201);
      const id = await evaluation.conversation('查看本地分支', project.body.id);
      const result = await evaluation.turn(
        id,
        'list-branches',
        '请用应用的 git_branches 工具查询这个项目所有本地分支，只回复分支名。不要执行命令、修改仓库或联网。工具不可用就直接说明。',
      );
      const calls = result.tools.filter((call) => call.tool === `${MCP_ASSISTANT_TOOL_PREFIX}git_branches`);
      evaluation.facts.found = result.reply.includes(name);
      evaluation.facts.requestedMode = /专业模式|简单模式|pro\s*(?:模式|mode)/i.test(result.reply);
      expect(calls.some((call) => call.input.id === project.body.id)).toBe(true);
      expect(result.reply).toContain(name);
      expect(result.reply).not.toMatch(/专业模式|简单模式|pro\s*(?:模式|mode)/i);
      expect((await repo.git('branch', '--show-current')).trim()).toBe('main');
      expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
