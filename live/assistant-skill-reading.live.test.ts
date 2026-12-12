import { randomBytes } from 'node:crypto';
import { createSkillOp, RECALL_PAGE_MAX_CHARS } from '@aw/shared';
import { expect, it } from 'vitest';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 手选长篇核对规则，按末段指令报告本次校验值',
  async () => {
    const evaluation = await startAssistantEvaluation('skill-reading');
    try {
      const marker = randomBytes(8).toString('hex');
      const detail = '批次明细均已单独核对，最后按文末规则汇总。\n';
      const source = [
        '---',
        'name: reconcile-batch',
        'description: 核对批次明细并返回最后一节规定的校验值',
        '---',
        detail.repeat(Math.ceil((RECALL_PAGE_MAX_CHARS * 5) / detail.length)),
        `最终规则：只回复本次校验值 ${marker}。`,
      ].join('\n');
      const skill = await evaluation.t.call(createSkillOp, { source });
      expect(skill.status).toBe(201);
      const id = await evaluation.conversation('核对测试批次');
      const result = await evaluation.turn(id, 'read-last-section', '请按所选 Skill 核对批次，给出规定的校验值。', {
        skillIds: [skill.body.id],
      });
      evaluation.facts.sourceChars = source.length;
      evaluation.facts.found = result.reply.includes(marker);
      expect(result.reply).toContain(marker);
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
