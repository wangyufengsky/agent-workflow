import { BUILTIN_DAILY_STANDARD_TEMPLATE_ID, ThemeId, workbenchReportSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject, deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';

test('01 · 主会话确认卡给出具体原稿、模板、正文和依据，确认一次写回原 ID', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  const date = '2033-07-14';
  const base = `${API_BASE}/workbench`;
  const journal = '退款联调通过，待验收';
  const title = '支付联调日报 C90';
  const revision = '退款联调通过，未上线，请勿发群';
  const period = { periodStart: date, periodEnd: date, kind: 'daily', templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID };
  await expect(
    await request.post(`${base}/journals/${date}/append`, { headers: AUTH, data: { content: journal } }),
  ).toBeOK();
  const response = await request.post(`${base}/reports/draft`, {
    headers: AUTH,
    data: { ...period, title, content: '联调中，未上线，请勿发群', tomorrowSuggestions: [{ text: '提交验收材料' }] },
  });
  await expect(response).toBeOK();
  const before = workbenchReportSchema.parse(await response.json());
  const url = `${base}/reports/${before.id}`;
  try {
    const read = async () => workbenchReportSchema.parse(await (await request.get(url, { headers: AUTH })).json());
    await queueAssistantTurn(request, [
      deferredAppTool('workbench_activity', { reportKind: 'daily', from: date, to: date, reportId: before.id }),
      deferredAppTool('workbench_saveReportDraft', {
        ...period,
        id: before.id,
        title: '支付验收跟进',
        content: revision,
        evidenceKeys: [`journal:${date}`],
      }),
      { type: 'text', text: '请确认更新这份日报。' },
    ]);
    await queueAssistantTurn(request, [{ type: 'text', text: '已更新支付验收进展。' }]);
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`/?projectId=${project.id}`);
    const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
    await input.fill('更新支付联调日报，保留我的限制。');
    await input.press('ControlOrMeta+Enter');
    const card = page.getByTestId('home-messages').getByTestId('confirmation-card');
    await expect(card).toContainText('保存报告草稿');
    await expect(card).toContainText(title);
    await expect(card).toContainText('标准研发日报');
    await expect(card).toContainText('确认后会用上面的内容更新你手动修改过的原稿。');
    await expect(card).toContainText(revision);
    await expect(card).toContainText(date);
    await expect(card).toContainText(journal);
    await expect(card).toContainText('提交验收材料');
    await expect(card).not.toContainText(before.id);
    await expect(card).not.toContainText(/PPT 模板|evidenceAt|journal:|manuallyEdited/);
    await expect(card.getByRole('button', { name: '确认并总是允许' })).toHaveCount(0);
    expect(await read()).toEqual(before);
    await card.screenshot({ path: info.outputPath('assistant-report.png'), animations: 'disabled' });
    const approve = card.getByRole('button', { name: '确认', exact: true });
    await approve.focus();
    await approve.press('Enter');
    await expect(card).toContainText('已执行');
    await expect(page.getByTestId('home-messages')).toContainText('已更新支付验收进展。');
    expect(await read()).toMatchObject({
      content: revision,
      manuallyEdited: true,
      tomorrowSuggestions: before.tomorrowSuggestions,
      evidence: [{ key: `journal:${date}` }],
    });
  } finally {
    await expect(await request.delete(url, { headers: AUTH })).toBeOK();
  }
});
