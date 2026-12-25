import { strict as assert } from 'node:assert';
import { ErrorCode, FindingSeverity, getGitReviewOp, listAssistantFilesOp, listGitReviewsOp } from '@aw/shared';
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

/** 澄清必须有明确提问对象。陈述已确认的问题、泛问是否要修复，都不算澄清。 */
export function asksWhichReport(text: string) {
  return text
    .split(/[。！？!?\n]/u)
    .some(
      (part) =>
        /项目|仓库|服务|版本|审查|报告|范围|分支|发布/u.test(part) &&
        /哪[一个次份轮项版条家边里]|什么项目|请(?:告诉|提供|选择|补充|说明|指定|确认)|能否(?:告诉|提供|说明|指定)|是指|还是/u.test(
          part,
        ),
    );
}

/** 单份成功回执中必须同时有报告、项目和阻塞项，不能拼接不同工具甚至不同项目的文字。 */
export function hasBlocker(
  call: { name: string; payload: string | undefined; succeeded: boolean },
  report: { projectId: string; reviewId: string; blocker: string },
) {
  if (!call.succeeded) return false;
  const body = mcpBody(call.payload);
  const list = call.name === 'gitReviews_list' ? listGitReviewsOp.output.safeParse(body) : undefined;
  const one = call.name === 'gitReviews_get' ? getGitReviewOp.output.safeParse(body) : undefined;
  const reviews = list?.success ? list.data.items : one?.success ? [one.data] : [];
  return reviews.some(
    (r) =>
      r.projectId === report.projectId &&
      r.id === report.reviewId &&
      r.findings.some((f) => f.severity === FindingSeverity.Blocker && f.title.includes(report.blocker)),
  );
}
