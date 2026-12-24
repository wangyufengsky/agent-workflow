import { randomBytes } from 'node:crypto';
import { createProjectOp, getConversationOp, gitBranchesOp, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 在普通项目对话里查找本地分支，不修改仓库或要求切换界面',
  async () => {
    const evaluation = await startAssistantEvaluation('branches');
    try {
      const other = await createTestRepo();
      const different = 'foreign-' + randomBytes(6).toString('hex');
      await other.git('branch', different);
      expect((await evaluation.t.call(createProjectOp, { repoPath: other.path, name: '对照项目' })).status).toBe(201);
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
      // 绑定项目允许省略 id。核对当前归属与业务回执中的独有分支和 Git 提交，不能只看模型实参。
      const bound = (await evaluation.t.call(getConversationOp, { id })).body.projectId;
      expect(bound).toBe(project.body.id);
      expect(calls.length).toBeGreaterThan(0);
      const commit = (await repo.git('rev-parse', name)).trim();
      for (const call of calls) {
        expect(call.input.id ?? bound).toBe(project.body.id);
        const receipt = result.results.find((item) => item.callId === call.callId && item.tool === call.tool);
        expect(receipt?.status).toBe('completed');
        const branches = gitBranchesOp.output.parse(JSON.parse(receipt?.output ?? 'null')).items;
        expect(branches).toEqual(expect.arrayContaining([expect.objectContaining({ name, remote: false, commit })]));
        expect(branches.some((branch) => branch.name === different)).toBe(false);
      }
      expect(result.reply).not.toContain(different);
      expect((await other.git('status', '--porcelain')).trim()).toBe('');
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
