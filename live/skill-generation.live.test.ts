import { randomUUID } from 'node:crypto';
import { generateSkillOp, listSkillsOp } from '@aw/shared';
import { expect, it } from 'vitest';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 从订单校验说明生成多文件 Skill 草稿，未经确认不入库',
  async () => {
    const evaluation = await startAssistantEvaluation('skill-generation');
    const { t, facts } = evaluation;
    try {
      const before = await t.call(listSkillsOp, {});
      const result = await t.call(generateSkillOp, {
        requestId: randomUUID(),
        materials: [
          '逐行核对订单数量与单价。总价不等于数量乘单价时，列出订单号和差额。样例 A001，2 件，每件 12 元，实付 20 元，差额 4 元。',
        ],
        instruction:
          '请生成订单总价核对 Skill，带 references/ 下的示例数据、templates/ 下的报告模板和 scripts/ 下无依赖的 Node 脚本。',
      });
      facts.status = result.status;
      expect(result.status).toBe(200);
      const files = result.body.files.map(({ path }) => path);
      facts.files = files;
      expect(result.body.source).toContain('description:');
      for (const dir of ['references/', 'templates/', 'scripts/']) {
        expect(
          files.some((file) => file.startsWith(dir)),
          dir,
        ).toBe(true);
      }
      expect((await t.call(listSkillsOp, {})).body).toEqual(before.body);
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
