import {
  AppError,
  type CheckEvidence,
  ErrorCode,
  followUpSchema,
  needsSpecificCheck,
  TASK_KEY_PREFIX,
} from '@aw/shared';
import { z } from 'zod';
import { userPassages } from './assistant.task-passages.ts';

// 这个标记只写入服务端的计划快照，不是工具入参。首次登记不算已检查。
export const workPlanSchema = followUpSchema.extend({
  repeatAfterMs: z.int().positive().optional(),
});
export type WorkPlan = z.infer<typeof workPlanSchema>;

export const reserved = (plan: WorkPlan, turnId: number, rootTurn: number) =>
  plan.repeatAfterMs !== undefined && turnId === rootTurn;
export function mayContinue(plan: WorkPlan, result: CheckEvidence) {
  if (plan.repeatAfterMs === undefined) return result.state === 'pending' || result.state === 'failure';
  // 在当前项目中查不到的编号不能证明成功或失败。只可按用户给出的次数复查同一个编号。
  return result.state === 'pending' || (result.state === 'blocked' && result.problem === 'unavailable');
}

// 唤醒时给模型的下一步和实际登记必须遵守同一个复查上限与截止时刻。
export function canRepeat(plan: WorkPlan, result: CheckEvidence, used: number, deadline: number) {
  return used < plan.maxChecks && deadline < plan.expiresAt && mayContinue(plan, result);
}

const configure = () =>
  new AppError(
    ErrorCode.ValidationFailed,
    'This check needs one exact task ID in the current project and a bounded delay. Ask the user to select a target and limits in the follow-up settings. Do not register a reminder instead.',
  );
const duration =
  /(?<![\d.一二三四五六七八九十两百千万])(\d{1,8}|[一二三四五六七八九十两]{1,3})\s*(秒钟?|分钟|小时|seconds?|minutes?|hours?)/giu;
function quantity(value: string) {
  if (/^\d+$/u.test(value)) return Number(value);
  const digit = (x: string) => '一二三四五六七八九'.indexOf(x.replace('两', '二')) + 1;
  const n = /^([一二三四五六七八九两]?)十([一二三四五六七八九]?)$/u.exec(value);
  if (n) return (n[1] ? digit(n[1]) : 1) * 10 + (n[2] ? digit(n[2]) : 0);
  return value.length === 1 ? digit(value) : 0;
}
function period(value: string) {
  const unit = /^(?:小时|h)/iu.test(value) ? 3600000 : /^(?:分钟|m)/iu.test(value) ? 60000 : 1000;
  return unit;
}
function limits(body: string, now: number, due: number) {
  const periods = Array.from(body.matchAll(duration), (m) => quantity(m[1] ?? '') * period(m[2] ?? ''));
  const first = periods[0];
  if (
    !first ||
    due - now !== first ||
    periods.length > 2 ||
    /截止|检查到|到期|截至|之前停止|\b(?:until|deadline)\b/iu.test(body)
  )
    throw configure();
  const repeat =
    /(?:再等|再次等待|继续等待|再查|每隔|wait again|check again|retry)/iu.test(body) &&
    !/(?:不要|不再|无需|禁止|别)\s*(?:再)?(?:等|查)/u.test(body);
  const requested =
    /(?:最多|至多|总共|一共|上限|at most)\s*(?:检查|查询|核对)?\s*(\d+|[一两二三四五六七八九十]+)\s*(?:次|轮|times?)/iu.exec(
      body,
    )?.[1];
  const maxChecks = repeat ? (requested ? quantity(requested) : 2) : 1;
  const repeatAfterMs = periods[1] ?? first;
  // 截止固定在登记时。为最后一次唤醒留出五分钟调度时间，后续等待不会延长期限。
  const expiresAt = due + (maxChecks - 1) * repeatAfterMs + 300000;
  if (expiresAt > now + 366 * 86400000) throw configure();
  return { maxChecks, repeatAfterMs, expiresAt };
}

// 仅从这条直接用户消息中识别本地任务。粘贴材料、工具传来的理由、恢复指令和授权来信均不可指定对象。
export function planTaskWait(
  text: string,
  now: number,
  due: number,
  projectId: string | null,
  resolveKey: (projectId: string, key: string) => string | undefined,
) {
  const body = userPassages(text)
    .map((p) => p.text)
    .join('\n')
    .trim();
  // 用户要自己查询时只登记提醒，不增加读取权限。
  if (/(?:提醒我(?:自己|去|手动)?(?:查|看|核|检查)|提醒我[，,。]?\s*(?:别|不要)|\bremind me\b)/iu.test(body)) return;
  const mentionsTask = /(?:任务|\btask\b|(?<![\w-])T-\d+)/iu.test(body);
  const asksForStatus =
    /(?:帮我看|查看|查|核实|核对|进度|是否完成|完成了吗|状态|\b(?:check|status|finished|complete)\b)/iu.test(body);
  if (!mentionsTask || !asksForStatus) {
    if (asksForStatus && needsSpecificCheck({ title: '', instruction: body })) throw configure();
    return;
  }
  if (/(?:不要|无需|禁止|不必|别|只提醒|do not|never)\s*(?:自动|再)?(?:等|查|检|看|核|check|wait)/iu.test(body))
    throw configure();
  const ids = [...new Set(body.match(/(?<![\w-])(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|T-\d+)(?![\w-])/giu))];
  const ref = ids[0];
  if (!projectId || !ref || ids.length !== 1) throw configure();
  const id = ref.toUpperCase().startsWith(TASK_KEY_PREFIX)
    ? resolveKey(projectId, ref.toUpperCase())
    : ref.toLowerCase();
  if (!id) throw configure();
  const plan = workPlanSchema.safeParse({
    target: { kind: 'task', id },
    ...limits(body, now, due),
    saveReceipt: false,
  });
  if (!plan.success) throw configure();
  return plan.data;
}
