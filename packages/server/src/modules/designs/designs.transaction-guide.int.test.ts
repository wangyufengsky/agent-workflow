import {
  AttemptKind,
  AttemptStatus,
  createDesignOp,
  DesignDiagramKind,
  DesignEvidenceClass,
  DesignSectionKind,
  ErrorCode,
  generateDesignOp,
  getDesignOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  reviseDesignSectionOp,
  ServerEventType,
  type SubmitDesignSectionInput,
  submissionGuideOutputSchema,
  submitDesignSectionInputSchema,
  TRANSACTION_EXPLORER_KEY,
  updateDesignOutlineOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const relPath = 'src/refunds.js';
const files = [{ relPath, responsibility: '退款入口', symbols: [] }];
const designer = { agent: OPENCODE_AGENT_NAME.designer };

function refund(sectionId: string): SubmitDesignSectionInput {
  const range = { evidenceClass: DesignEvidenceClass.Static, lineStart: 1, lineEnd: 1 } as const;
  const diagramId = 'refund';
  return {
    sectionId,
    summary: '退款路径',
    blocks: [
      { type: 'transaction', title: '退款', evidence: [{ relPath, ...range }], diagramId },
      { type: 'diagram_ref', diagramId },
    ],
    diagrams: [
      {
        id: diagramId,
        kind: DesignDiagramKind.BusinessFlow,
        title: '退款请求',
        nodes: [
          { id: 'entry', label: '接收请求' },
          { id: 'gateway', label: '调用网关' },
        ],
        edges: [{ id: 'dispatch', from: 'entry', to: 'gateway', kind: 'call', evidencePath: relPath, ...range }],
      },
    ],
    files,
  };
}

function checkGuide(value: unknown, sectionId: string, transaction: boolean) {
  const guide = submissionGuideOutputSchema.parse(value);
  const example = submitDesignSectionInputSchema.parse(guide.example);
  expect(example.sectionId).toBe(sectionId);
  const profile = example.blocks.find((block) => block.type === 'transaction');
  expect.soft(Boolean(profile)).toBe(transaction);
  if (profile)
    expect(example.diagrams).toMatchObject([{ id: profile.diagramId, kind: DesignDiagramKind.BusinessFlow }]);
  return guide;
}

it.each([TRANSACTION_EXPLORER_KEY, 'general'])(
  '非流程章的文件归属冲突与后续改写按本章档案提供纠错示例 %s',
  async (templateKey) => {
    const t = await createTestApp();
    try {
      const { project } = await addProject(t, {
        files: { [relPath]: 'export const refund = id => gateway.refund(id);\n' },
      });
      const {
        body: { id },
      } = await t.call(createDesignOp, { projectId: project.id, templateKey, aiReviewEnabled: false });
      const outline = await t.call(updateDesignOutlineOp, {
        id,
        sections: [
          { kind: DesignSectionKind.Module, title: '退款服务', scopePaths: ['src'], selected: true },
          { kind: DesignSectionKind.Custom, title: '网关调用', scopePaths: ['src'], selected: true },
        ],
      });
      const [owner, target] = outline.body.sections;
      if (!owner || !target) throw new Error('Expected two design sections');
      const claim = {
        sectionId: owner.id,
        summary: '模块',
        blocks: [{ type: 'markdown', markdown: '入口' }],
        files,
        diagrams: [],
      };
      const payload = refund(target.id);
      const submit = McpToolName.SubmitDesignSection;
      const guide = McpToolName.GetSubmissionGuide;
      t.fake.enqueue(script().callTool(submit, claim), designer);
      t.fake.enqueue(
        script()
          .callTool(guide)
          .callTool(submit, refund(owner.id))
          .callTool(submit, payload)
          .callTool(guide)
          .callTool(submit, { sectionId: target.id })
          .callTool(guide)
          .callTool(submit, { ...payload, files: [] }),
        designer,
      );
      const finished = waitForEvent(
        t.app.events,
        ServerEventType.DesignUpdated,
        () => t.app.services.designs.get(id).doneSections === 2,
      );
      expect((await t.call(generateDesignOp, { id })).status).toBe(200);
      await finished;
      await t.fake.settled();
      // 错章提交不能改变本章指引。正确章节的同一份档案仅与首章的文件归属冲突。
      const [initial, retry, missingFields] = t.fake.toolCalls.filter((call) => call.name === guide);
      const [wrong, rejected] = t.fake.toolCalls.filter((call) => call.isError);
      const error = z.object({ guide: submissionGuideOutputSchema });
      checkGuide(initial?.result, target.id, false);
      checkGuide(error.parse(wrong?.result).guide, target.id, false);
      expect(rejected).toMatchObject({
        isError: true,
        result: { code: ErrorCode.ValidationFailed, details: { issues: [{ path: ['files', 0, 'relPath'] }] } },
      });
      const transaction = templateKey === TRANSACTION_EXPLORER_KEY;
      checkGuide(error.parse(rejected?.result).guide, target.id, transaction);
      expect(checkGuide(retry?.result, target.id, transaction).lastRejection?.fields).toEqual(['files.0.relPath']);
      checkGuide(missingFields?.result, target.id, transaction);
      const saved = (await t.call(getDesignOp, { id })).body;
      expect(saved.files).toContainEqual(
        expect.objectContaining({ relPath, sectionId: owner.id, responsibility: '退款入口' }),
      );
      const [graph] = saved.diagrams;
      expect(graph).toMatchObject({ sectionId: target.id, edges: payload.diagrams[0]?.edges });
      expect(saved.sections[1]?.blocks).toEqual(payload.blocks.map((block) => ({ ...block, diagramId: graph?.id })));

      // 改写使用已落库的本章档案，不带入上一次的拒绝，也不影响仅负责文件的另一章。
      for (const section of [{ ...payload, files: [] }, claim]) {
        const sectionId = section.sectionId;
        t.fake.enqueue(
          script()
            .callTool(guide)
            .callTool(submit, { ...section, summary: '已核对' }),
          designer,
        );
        const revised = waitForEvent(
          t.app.events,
          ServerEventType.AttemptUpdated,
          ({ attempt }) => attempt.kind === AttemptKind.DesignRevise && attempt.status === AttemptStatus.Succeeded,
        );
        expect((await t.call(reviseDesignSectionOp, { id, sectionId, instruction: '核对交易入口' })).status).toBe(200);
        await revised;
        await t.fake.settled();
        const fresh = t.fake.toolCalls.filter((call) => call.name === guide).at(-1);
        expect(
          checkGuide(fresh?.result, sectionId, transaction && sectionId === target.id).lastRejection,
        ).toBeUndefined();
      }
    } finally {
      await t.close();
    }
  },
);
