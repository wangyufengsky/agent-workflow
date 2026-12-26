import {
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  confirmAssistantCallOp,
  createConversationOp,
  ErrorCode,
  getWorkbenchReportOp,
  OperationRisk,
  saveWorkbenchReportDraftOp,
  updateSettingsOp,
  updateWorkbenchReportOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { pendingApprovals, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';

it.each([false, true])('批准修订人工稿须使用所见版本，审批前再次编辑 %s', async (changed) => {
  const t = await createTestApp();
  try {
    const editor = (await t.call(createConversationOp, {})).body;
    const source = {
      kind: 'daily',
      periodStart: '2026-12-25',
      periodEnd: '2026-12-25',
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      title: '联调日报',
      content: '退款接口阻塞',
    } as const;
    const evidence = [
      {
        key: 'journal:2026-12-25',
        kind: 'journal' as const,
        ref: '2026-12-25',
        title: '工作志',
        summary: source.content,
        projectId: null,
      },
    ];
    const tomorrowSuggestions = ['复核退款'];
    const { body: initial } = await t.call(saveWorkbenchReportDraftOp, { ...source, evidence, tomorrowSuggestions });
    const { body: manual } = await t.call(updateWorkbenchReportOp, {
      id: initial.id,
      updatedAt: initial.updatedAt,
      content: '未上线，请勿发群',
    });
    const read = async () => (await t.call(getWorkbenchReportOp, { id: initial.id })).body;
    const proposal = {
      ...source,
      id: manual.id,
      updatedAt: manual.updatedAt,
      content: manual.content + '。已通知开发。',
    };
    if (changed) await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [saveWorkbenchReportDraftOp.id] });
    const request = await runDeferredTool(t, editor.id, 'workbench_saveReportDraft', proposal);
    expect(request.isError).toBe(false);
    const approvals = await pendingApprovals(t, editor.id);
    expect(approvals).toMatchObject([
      { operationId: saveWorkbenchReportDraftOp.id, risk: OperationRisk.Critical, input: proposal },
    ]);
    const [card] = approvals;
    if (!card) throw new Error('Expected a single confirmation');
    expect(await read()).toEqual(manual);
    if (changed)
      await t.call(updateWorkbenchReportOp, { id: manual.id, updatedAt: manual.updatedAt, content: '复核未通过' });
    const approved = (await t.call(confirmAssistantCallOp, { id: card.id })).body;
    if (changed) {
      expect(approved.result).toMatchObject({ ok: false, error: { code: ErrorCode.WorkbenchEditConflict } });
      expect((await read()).content).toBe('复核未通过');
    } else {
      expect(approved.result?.ok).toBe(true);
      expect(await read()).toMatchObject({
        id: manual.id,
        content: proposal.content,
        manuallyEdited: true,
        evidence,
        tomorrowSuggestions,
      });
    }
  } finally {
    await t.close();
  }
});
