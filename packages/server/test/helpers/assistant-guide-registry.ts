import { getSkillCatalogOp } from '@aw/shared';
import { createTestApp } from './app.ts';

/** 服务端完整定义包含未直连的工具。此入口只在进程内可用。 */
export async function readAssistantGuideRegistry() {
  const app = await createTestApp();
  try {
    return { tools: [...app.app.assistantTools()], skills: (await app.call(getSkillCatalogOp, {})).body.builtin };
  } finally {
    await app.close();
  }
}
