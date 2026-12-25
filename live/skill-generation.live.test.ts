import { randomUUID } from 'node:crypto';
import { generateSkillOp, listSkillsOp, previewSkillOp } from '@aw/shared';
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
      const { name, source, files: resources } = result.body;
      const files = resources.map(({ path }) => path);
      facts.files = files;
      expect(result.body.source).toContain('description:');
      for (const dir of ['references/', 'templates/', 'scripts/']) {
        expect(
          resources.some(
            ({ path, data }) => path.startsWith(dir) && Buffer.from(data, 'base64').toString().trim().length > 0,
          ),
          dir,
        ).toBe(true);
      }
      // 只按文件预览，不落库，也不执行生成的脚本。
      const entry = { path: 'SKILL.md', data: Buffer.from(source).toString('base64') };
      const preview = await t.call(previewSkillOp, { input: { files: [entry, ...resources] } });
      facts.previewStatus = preview.status;
      expect(preview.status).toBe(200);
      expect(preview.body.items).toMatchObject([{ name, source, files: resources }]);
      expect((await t.call(listSkillsOp, {})).body).toEqual(before.body);
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
