import { readFile } from 'node:fs/promises';
import { AssistantToolName, assistantToolName, McpToolName } from '@aw/shared';
import { expect, it } from 'vitest';
import { delegatedTargets } from './assistant.delegated-catalog.ts';

it('57D 的项目、正式任务、专业资料、个人工作台、应用设置和统计操作与委派校验逐项对应', async () => {
  const doc = await readFile(
    new URL('../../../../../docs/design/unified-main-agent/tool-scopes.md', import.meta.url),
    'utf8',
  );
  const section = doc.slice(doc.indexOf('## D2.'), doc.indexOf('## D4.'));
  const application = doc
    .split('\n')
    .filter((line) => /\| (统计|应用与环境|角色和工作流定义|个人工作台) \|/.test(line));
  const names = section
    .split('\n')
    .concat(application)
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => Array.from((line.split('|')[1] ?? '').matchAll(/`(\w+)`/g), ([, name]) => name));
  const custom = [
    AssistantToolName.GetAppStatus,
    AssistantToolName.GetCurrentTime,
    AssistantToolName.ExportDeck,
    AssistantToolName.InvestigateDatabase,
    McpToolName.SearchDesigns,
    McpToolName.ReadDesignSection,
  ];
  expect([...Array.from(delegatedTargets.keys(), assistantToolName), ...custom].sort()).toEqual(names.sort());
});
