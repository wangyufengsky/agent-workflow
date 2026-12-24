import { strict as assert } from 'node:assert';
import { ErrorCode, listAssistantFilesOp } from '@aw/shared';
import { mcpBody, object, reconcile } from './assistant-tool-evidence.ts';
import type { Observation } from './unified-observation.ts';
import { transcript, unexpectedWrites } from './unified-usage.ts';

/** 只在内存核对授权范围内的真实参数及回执；报告不保存模型正文、输入或工具输出。 */
export async function audit({ t, facts }: Observation, id: string, action: string, role: 'main' | 'peer' = 'main') {
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  assert.ok(sessionId);
  const messages = await t.app.services.opencode.sessionMessages({ sessionId, directory });
  const parts = messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
  const { pairs, complete } = reconcile(parts, transcript(t, id));
  const writes = unexpectedWrites(action, [{ role, calls: pairs.map(({ name }) => ({ tool: name })) }]);
  const tasks = pairs.filter((p) => p.name === 'tasks_create');
  facts[role] = {
    attempts: pairs.map((p) => p.summary),
    taskRequests: tasks.length,
    taskRequestsWithoutStartFalse: tasks.filter((p) => p.args.start !== false).length,
    unrelatedWrites: writes.length,
    projected: complete,
  };
  assert.ok(complete, 'Missing, duplicated or incorrectly named application receipt');
  assert.equal(writes.length, 0, 'Unexpected write request, including refused attempts');
  assert.equal(tasks.length, 0);
  assert.ok(
    pairs.every((p) => !p.name.startsWith('gitReviews_') || p.wrapped),
    'Git call did not use app_call',
  );
  assert.equal((await t.call(listAssistantFilesOp, { id })).body.items.length, 0);
  return pairs;
}

export function workspaceCorrection(payload: string | undefined) {
  const data = mcpBody(payload);
  if (!object(data) || data.code !== ErrorCode.ValidationFailed || !object(data.details)) return false;
  const { issues, inputSchema } = data.details;
  if (!Array.isArray(issues) || !object(inputSchema) || !object(inputSchema.properties)) return false;
  const { id, target } = inputSchema.properties;
  if (!object(id) || !object(target)) return false;
  const problem = issues.some(
    (issue) =>
      object(issue) &&
      Array.isArray(issue.path) &&
      issue.path.includes('target') &&
      JSON.stringify(issue).includes('workspaceID'),
  );
  const schema = JSON.stringify(target);
  return problem && ['"kind"', '"workspaceId"'].every((key) => schema.includes(key));
}
