import {
  AttemptKind,
  getAttemptContextOp,
  listMcpToolsOp,
  MCP_TOOL_PREFIX,
  ServerEventType,
  SessionAgent,
} from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp } from '../../../test/helpers/app.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

it('@opencode 研究专员可见定义与提供方的真实负担', async () => {
  const provider = compactionProvider();
  const t = await createTestApp({ realOpencode: true, env: await provider.start() });
  try {
    await t.app.start(t.port);
    const { project } = await addProject(t);
    const ended = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === AttemptKind.Research && attempt.endedAt !== null,
      30000,
    );
    const attempt = await t.app.services.attempts.start({
      kind: AttemptKind.Research,
      agent: SessionAgent.Researcher,
      title: 'Controlled inventory',
      prompt: 'Find controlled evidence.',
      model: 'fixture/inventory',
      taskId: null,
      nodeId: null,
      projectId: project.id,
      roleId: null,
      directory: project.repoPath,
    });
    await ended;
    const {
      body: { budget },
    } = await t.call(getAttemptContextOp, { id: attempt.id });
    const {
      body: { items },
    } = await t.call(listMcpToolsOp, {});
    const allowed = new Set(
      items.filter((t) => t.allowedKinds.includes(AttemptKind.Research)).map((t) => MCP_TOOL_PREFIX + t.name),
    );
    const tools = provider.requests.find((r) => r.tools.length)?.tools ?? [];
    const names = tools.map((t) => z.object({ function: z.object({ name: z.string() }) }).parse(t).function.name);
    const counted = tools.filter((_, i) => names[i]?.startsWith(MCP_TOOL_PREFIX));
    const valid = tools.filter((_, i) => allowed.has(names[i] ?? ''));
    const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
    console.info(
      'controlled research',
      JSON.stringify({
        budget: budget?.toolSizes,
        provider: {
          total: tools.length,
          exec: counted.length,
          bytes: bytes(counted),
          allowed: valid.length,
          allowedBytes: bytes(valid),
        },
      }),
    );
    const sizes = budget?.toolSizes;
    if (!sizes) throw new Error('No research tool budget');
    expect(valid.length).toBeGreaterThan(0);
    expect(sizes.toolCount).toBe(valid.length);
    expect(sizes.toolBytes + sizes.wrapperBytes).toBe(bytes(valid));
    expect(sizes.restrictedToolCount ?? 0).toBe(counted.length - valid.length);
    expect(sizes.restrictedToolBytes ?? 0).toBe(bytes(counted) - bytes(valid));
    expect(toolCost(sizes, 4).knownBytes).toBe(bytes(tools));
  } finally {
    await t.close();
    await provider.close();
  }
});
