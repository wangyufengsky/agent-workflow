import { readFile } from 'node:fs/promises';
import { assistantToolName } from '@aw/shared';
import { expect, it } from 'vitest';
import { delegatedTargets } from './assistant.delegated-catalog.ts';

it('57D 的项目、正式任务和团队操作与委派校验逐项对应', async () => {
  const doc = await readFile(
    new URL('../../../../../docs/design/unified-main-agent/tool-scopes.md', import.meta.url),
    'utf8',
  );
  const team = doc
    .slice(doc.indexOf('## D3.'), doc.indexOf('## D4.'))
    .split('\n')
    .filter((line) => line.startsWith('| `team_'))
    .join('\n');
  const section = doc.slice(doc.indexOf('## D2.'), doc.indexOf('## D3.')) + team;
  const names = section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => Array.from((line.split('|')[1] ?? '').matchAll(/`(\w+)`/g), ([, name]) => name));
  expect(Array.from(delegatedTargets.keys(), assistantToolName).sort()).toEqual(names.sort());
});
