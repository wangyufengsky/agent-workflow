import { openDevelopmentConversationOp } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';

export async function buildWorkspace(
  request: APIRequestContext,
  own: (id: string) => void,
  projectId: string,
  kind: 'direct' | 'isolated',
  workspaceId?: string,
) {
  const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId, kind, workspaceId, agentId: 'build' },
  });
  await expect(response).toBeOK();
  const { id, workspace } = openDevelopmentConversationOp.output.parse(await response.json());
  own(id);
  if (!workspace) throw new Error('Build conversation has no workspace');
  return { id, workspace };
}

export async function askFromBuild(page: Page) {
  await page.getByRole('main').getByRole('button', { name: '添加资料与上下文', exact: true }).click();
  await page.getByRole('menuitem', { name: '发起协作' }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '知识问答', exact: true }).click();
  return page.getByRole('dialog', { name: '知识问答', exact: true });
}
