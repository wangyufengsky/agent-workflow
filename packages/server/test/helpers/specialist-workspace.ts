import { DevelopmentWorkspaceKind, openDevelopmentConversationOp } from '@aw/shared';
import type { TestApp } from './app.ts';

/** 专业对象与开发对话指向同一个登记过的真实工作树。 */
export async function isolatedWorkspace(app: TestApp, projectId: string) {
  const { body } = await app.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Isolated,
  });
  if (!body.workspace) throw new Error('Expected an isolated checkout');
  return body.workspace;
}
