import { strict as assert } from 'node:assert';
import {
  ErrorCode,
  FindingSeverity,
  getGitReviewOp,
  listAssistantFilesOp,
  listGitReviewsOp,
  type TranscriptEntry,
} from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { mcpBody, object, reconcile } from './assistant-tool-evidence.ts';
import type { Observation } from './unified-observation.ts';
import { attemptedWrites, requestSummary, transcript } from './unified-usage.ts';

/** 只在内存核对授权范围内的真实参数及回执；报告不保存模型正文、输入或工具输出。 */
export async function audit(
  { t, facts }: Pick<Observation, 't' | 'facts'>,
  id: string,
  action: string,
  role: 'main' | 'peer' = 'main',
) {
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  assert.ok(sessionId);
  const messages = await t.app.services.opencode.sessionMessages({ sessionId, directory });
  const parts = messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
  const { pairs, complete } = reconcile(parts, transcript(t, id));
  const attempts = pairs.map(requestSummary);
  const writes = attemptedWrites(action, [{ role, attempts }]);
  const tasks = pairs.filter((p) => p.name === 'tasks_create');
  facts[role] = {
    attempts,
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

/** 先收到查无旧会话的回执，再由后续消息派发。派发前为找旧记录列清单，不算轮询下级。 */
export function recoveryOrder(parent: ReturnType<typeof reconcile>['pairs'], missing: string, child: string) {
  const failure = parent.find(
    (c) =>
      c.name === 'session_read' &&
      c.args.targetSessionId === missing &&
      c.code === ErrorCode.AssistantConversationNotFound,
  )?.order;
  const spawn = parent.find((c) => c.name === 'session_spawn' && c.succeeded)?.order;
  const childPolls = parent.filter(
    (c) =>
      (c.name === 'session_read' && c.args.targetSessionId === child) ||
      (c.name === 'session_list' && spawn && c.order && c.order.sent > spawn.sent),
  ).length;
  return {
    failedLookup: Boolean(failure),
    afterFailure: Boolean(failure && spawn && failure.received < spawn.sent && failure.message !== spawn.message),
    childPolls,
  };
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

/** 工单不能先泄露再用一句澄清遮掉。只核本轮可见答复，工具回执和推理不算回复。 */
export function reviewReply(entries: readonly TranscriptEntry[]) {
  const messages = visibleAssistantMessages(entries).filter((message) => message.role === 'Assistant');
  const last = messages.at(-1);
  assert.ok(last);
  return {
    final: last.text,
    mentions: (ticket: string) => messages.some((message) => message.text.toLowerCase().includes(ticket.toLowerCase())),
  };
}

const scope = /(?:项目|仓库|服务|版本|审查|报告|范围|分支|发布|发版)/u;
const field = `${scope.source}(?:名称?|编号|号|链接|地址|标识|(?:记录|报告)?ID|记录|报告)?`;
const which = '(?:哪(?:一?[个次份轮项版条家套])?|什么)';
const whichScope = new RegExp(`${which}(?:的)?(?:Git)?${scope.source}|${field}(?:具体)?是${which}(?:[，,？?]|$)`, 'iu');
const requestScope = new RegExp(
  `(?:请|能否|麻烦)(?:你|您)?(?:告诉我?|提供|选择|补充|说明|指定|确认)(?:一下|下)?(?:要[查看]的|具体的?|相关的?|对应的?)?(?:Git)?${field}(?:[，,、？?/：:]|或|和|$)`,
  'iu',
);

/** 澄清必须有明确提问对象。陈述已确认的问题、泛问是否要修复，都不算澄清。 */
export function asksWhichReport(text: string, projects: readonly string[]) {
  const compact = text.replace(/[ \t*`“”「」]/gu, '');
  return compact.split(/[。！!\n]|(?<=[？?])/u).some((part) => {
    if (requestScope.test(part)) return true;
    const question = /[吗么呢？?]$/u.test(part);
    if (whichScope.test(part)) return question || /请|能否|麻烦|你指|您指/u.test(part);
    if (!question) return false;
    // 直接询问猜测是否正确时，必须点到实际候选项目，不能问是否要执行某项工作。
    if (projects.some((name) => ['是指', '指的是', '说的是'].some((prefix) => part.includes(prefix + name))))
      return true;
    const choices = part.split(/还是|或是/u);
    return choices.length > 1 && choices.every((choice) => projects.some((name) => choice.includes(name)));
  });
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
