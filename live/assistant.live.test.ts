import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProjectOp, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localTime } from '../packages/server/src/modules/assistant/assistant.context.ts';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';
import { completedOperations } from './assistant-tool-evidence.ts';

/** A-09: one real conversation with the assistant (07 §6), the free test model. */
const PROJECT_NAME = '库存服务';
const DAY_MS = 86_400_000;

let evaluation: AssistantEvaluation;
let projectId: string;

beforeAll(async () => {
  evaluation = await startAssistantEvaluation('assistant');
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'aw-live-assistant-')));
  await runGit(['init', '-q', '-b', 'main'], { cwd: repo });
  await runGit(
    ['-c', 'user.name=aw-live', '-c', 'user.email=aw-live@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'],
    {
      cwd: repo,
    },
  );
  const created = await evaluation.t.call(createProjectOp, { repoPath: repo, name: PROJECT_NAME });
  expect(created.status).toBe(201);
  projectId = created.body.id;
  // opencode may take up to OPENCODE_START_TIMEOUT_MS to come up.
}, 60_000);
afterAll(() => evaluation.close());

describe('@live 应用助手', () => {
  it('查明天的日期并列出项目：调用 get_current_time 与 projects_list，回复包含两者', async () => {
    const id = await evaluation.conversation('assistant');
    const { entries, reply } = await evaluation.turn(id, 'assistant', '明天是几月几号？另外列出我的项目。');
    const tools = entries.flatMap((e) => (e.kind === 'tool_call' ? [e.data.tool] : []));
    const errors = entries.filter((e) => e.kind === 'error');
    await mkdir(new URL('reports', import.meta.url), { recursive: true });
    const report = new URL(`reports/assistant-${new Date().toISOString().replaceAll(':', '-')}.json`, import.meta.url);
    await writeFile(report, JSON.stringify({ model: TEST_MODEL, tools, reply, errors }, null, 2));

    expect(errors).toEqual([]);
    expect(tools).toEqual(
      expect.arrayContaining([
        `${MCP_ASSISTANT_TOOL_PREFIX}get_current_time`,
        `${MCP_ASSISTANT_TOOL_PREFIX}projects_list`,
      ]),
    );
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(completedOperations(entries, 'get_current_time').map((c) => c.output)).toContainEqual(
      expect.objectContaining({ date: localTime(Date.now(), zone).date, timeZone: zone }),
    );
    expect(completedOperations(entries, 'projects_list').map((c) => c.output)).toContainEqual(
      expect.objectContaining({
        items: expect.arrayContaining([expect.objectContaining({ id: projectId, name: PROJECT_NAME })]),
      }),
    );
    const tomorrow = localTime(Date.now() + DAY_MS, zone).date;
    const [, month, day] = tomorrow.split('-').map(Number);
    expect(reply).toMatch(new RegExp(`${tomorrow}|${month}\\s*月\\s*${day}\\s*日|${month}/${day}`));
    expect(reply).toContain(PROJECT_NAME);
  });
});
