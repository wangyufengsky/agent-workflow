import { z } from 'zod';
import { scheduleRunTriggerSchema } from '../../enums/schedule.ts';
import { ReportDisposition, RuleAction, RuleRunStatus, SessionRuleStatus } from '../../enums/session-rules.ts';
import { conversationRef } from './continuity.ts';
import { scheduleFrequencySchema } from './schedules.ts';
import { checkEvidenceSchema, checkTargetSchema } from './session-check.ts';

const id = z.string().trim().min(1).max(160);
const note = z.string().trim().min(1).max(2000);
export const ruleFrequencySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('once'),
      at: z.iso.datetime({ offset: true }).optional(),
      delaySeconds: z
        .int()
        .min(1)
        .max(365 * 86400)
        .optional(),
    })
    .refine((v) => !!v.at !== !!v.delaySeconds, 'Use one of at or delaySeconds'),
  z.object({ kind: z.literal('interval'), minutes: z.int().min(1).max(525600) }),
  scheduleFrequencySchema.options[0],
  scheduleFrequencySchema.options[1],
]);
export type RuleFrequency = z.infer<typeof ruleFrequencySchema>;
export const ruleSpecSchema = z.object({
  title: z.string().trim().min(1).max(100),
  instruction: note,
  frequency: ruleFrequencySchema,
  changesOnly: z.boolean(),
  check: checkTargetSchema.optional(),
  endAt: z.int().positive().max(8640000000000000).optional(),
  maxRuns: z.int().positive().max(100000).optional(),
  stopWhen: note.optional(),
});
export type RuleSpec = z.infer<typeof ruleSpecSchema>;
type CheckIntent = Pick<RuleSpec, 'title' | 'instruction' | 'stopWhen' | 'check'>;
// 把括号里的补充说明独立分句。项目编号、仓库路径间的逗号不会截断外层对象，
// 补充说明中的查询也不能借用外层的本地证据。
function checkClauses(text: string) {
  const parents: string[] = [];
  const groups: string[] = [];
  let current = '';
  for (const part of text.split(/([()（）])/u)) {
    if (part === '(' || part === '（') {
      parents.push(current);
      current = '';
    } else if ((part === ')' || part === '）') && parents.length) {
      groups.push(current);
      current = parents.pop() + '()';
    } else current += part;
  }
  return [...parents, current, ...groups].join('\n').split(/[，,。；;\n]|同时|并且|并(?=检查|核对|查询|查看)/u);
}
export function needsSpecificCheck(spec: CheckIntent) {
  if (spec.check) return false;
  const text = [spec.title, spec.instruction, spec.stopWhen].join(' ');
  // 未绑定的旧计划只能看到时钟、Git 工作区和近期项目任务。外部对象不能靠无关的项目近况作证。
  if (
    /(?:\bCI(?:\/CD)?\b|\b(?:https?|api|rpc|endpoint|gateway|server|uptime|availability|webhook)\b|流水线|(?:指定|测试)构建|(?:固定|指定)编号.{0,12}构建|构建\s*(?:#|编号|ID|[A-Z]+[-_0-9]|[0-9])|\bbuild[ #:_-]+\w|(?:指定|测试|健康检查)服务|服务(?:是否|状态|可用性|健康|端点|恢复)|网关|接口|站点|网址|域名|连通|健康检查|响应码|状态码|网页|health[ -]?check)/iu.test(
      text,
    )
  )
    return true;
  // 按子句分别判定，附带的时区或分支要求不能替另一个对象提供证据。
  const local =
    /(?:当前时间|本地时间|时区|星期|日期|工作区|分支|提交号|干净|近期任务|最近任务|项目概况|\b(?:git|workspace|commit|branch|clock|time zone)\b)/iu;
  const monitor = /(?:监测|监控|探测|可用性|能否|是否|有没有|恢复就|恢复后|\b(?:monitor|probe|reachable)\b)/iu;
  const query = /(?:检查|核对|查询|查看|\bcheck\b)/iu;
  // “检查结果的变化”和“首次检查时”描述本规则，不为它新增取证对象。
  const reference =
    /(?:检查|核对|查询)结果(?=相|变化|发生|有|未|无|的变化|与|和|不变|$)|(?:首次|每次|本次|上次|下次)检查(?=时|后|$)/gu;
  // 只去掉句末对计划本身的操作。“继续检查订单”仍要核实订单，不能把整句当作计划操作。
  const scheduleAction =
    /(?:(?:停止|结束|暂停|取消|继续|终止)(?:此|该|本次|本|这次|这个|后续)?(?:定时|周期性?)?检查|\b(?:stop|end|pause|cancel|continue) (?:(?:this|the) )?(?:scheduled )?check)[.!！]?$/iu;
  function needsTarget(part: string, instruction = false) {
    return checkClauses(part).some((raw) => {
      const clause = raw.trim().replace(scheduleAction, '').replace(reference, '').trimEnd();
      if (!monitor.test(clause) && !(instruction && query.test(clause))) return false;
      // 一般进度检查可采用项目近况。未知的指定对象必须先绑定，不以当前时钟兜底。
      if (
        /(?:检查|查看|核对|查询)(?:一下)?(?:项目)?(?:进度|近况|构建|状态|时间)$|^(?:构建|状态|进度|定时|例行)?检查$/u.test(
          clause,
        )
      )
        return false;
      return !local.test(clause);
    });
  }
  return needsTarget(spec.instruction, true) || needsTarget(spec.title) || needsTarget(spec.stopWhen ?? '');
}

// 服务响应码与业务成功是独立条件。只接受一次观察可以完整验证的表达式，
// 否定、多次采样和多个状态码不能靠抽取文本里的第一个数字解释。
export function checkCondition(kind: NonNullable<RuleSpec['check']>['kind'], stopWhen?: string) {
  if (!stopWhen?.trim()) return;
  const value = stopWhen
    .trim()
    .replace(/[。.!！]$/u, '')
    .trim()
    .replace(/^(?:首次|第一次|一旦|当)\s*/u, '')
    .replace(/\s*(?:时|后|就|即)?(?:通知(?:我)?(?:并|后)?(?:停止|结束)?|停止|结束)$/u, '')
    .trim();
  const code = /^(?:返回\s*)?(?:HTTP\s*(?:状态码)?|状态码)\s*(?:为|等于|=|:|：)?\s*([245]\d{2})$/iu.exec(value);
  if (code && kind === 'service') {
    const http = Number(code[1]);
    if (http !== 401 && http !== 403) return http;
  }
  if (
    /^(?:服务|接口|网关|构建|任务)?(?:已)?(?:恢复(?:正常|可用)?|成功|完成|通过|可用|就绪|正常)$|^(?:healthy|available|success|successful|passed|completed)$/iu.test(
      value,
    )
  )
    return 'success' as const;
  if (/^(?:服务|接口|网关|构建|任务)?(?:失败|不可用|异常)$|^(?:failed|failure|unavailable)$/iu.test(value))
    return 'failure' as const;
  return 'unsupported' as const;
}
export function ruleEvidenceSource(spec: CheckIntent) {
  if (!spec.check)
    return needsSpecificCheck(spec)
      ? { kind: 'missing' as const, problem: 'target' as const }
      : { kind: 'local' as const };
  const condition = checkCondition(spec.check.kind, spec.stopWhen);
  if (condition === 'unsupported') return { kind: 'missing' as const, problem: 'condition' as const };
  return { kind: 'bound' as const, target: spec.check, condition };
}

export const ruleCommandSchema = conversationRef
  .extend({
    action: z.enum(RuleAction),
    clientKey: id,
    ruleId: id.optional(),
    revision: z.int().positive().optional(),
    spec: ruleSpecSchema.optional(),
    expectedZone: z.string().min(1).max(120).optional(),
    runId: id.optional(),
  })
  .refine(
    (v) =>
      (v.action === 'create' ? !v.ruleId && !v.revision : !!v.ruleId && !!v.revision) &&
      (v.action === 'create' || v.action === 'edit') === !!v.spec &&
      (v.action === 'run' || (v.action === 'stop') === !!v.runId),
    'Check action, rule ID, revision and run ID',
  );
export type RuleCommand = z.infer<typeof ruleCommandSchema>;
export const ruleReportSchema = z.object({
  runId: id,
  revision: z.int().positive(),
  disposition: z.enum(ReportDisposition),
  summary: note,
  evidence: note,
});
export type RuleReport = z.infer<typeof ruleReportSchema>;
export const ruleIssueSchema = z.object({
  field: z.enum(['spec', 'report']),
  reason: z.enum(['syntax', 'version', 'structure', 'enum', 'reference']),
});
export type RuleIssue = z.infer<typeof ruleIssueSchema>;
export const sessionRuleRunSchema = z.object({
  ordinal: z.int(),
  id,
  ruleId: id,
  revision: z.int(),
  spec: ruleSpecSchema.nullable(),
  issue: ruleIssueSchema.optional(),
  status: z.enum(RuleRunStatus),
  trigger: scheduleRunTriggerSchema,
  retryOf: id.nullable().optional(),
  dueAt: z.int(),
  missed: z.int(),
  startedAt: z.int().nullable(),
  finishedAt: z.int().nullable(),
  turnId: z.int().nullable(),
  problem: z.string().nullable(),
  report: ruleReportSchema.nullable(),
  observation: checkEvidenceSchema.optional(),
  tokens: z.int().nullable(),
  reportedCostUsd: z.number().nonnegative().nullable(),
  model: z.string().nullable(),
});
export type SessionRuleRunDTO = z.infer<typeof sessionRuleRunSchema>;
export const sessionRuleSchema = z.object({
  id,
  ordinal: z.int(),
  ownerId: id,
  projectId: z.string().nullable(),
  title: z.string(),
  revision: z.int(),
  status: z.enum(SessionRuleStatus),
  spec: ruleSpecSchema.nullable(),
  issue: ruleIssueSchema.optional(),
  used: z.int(),
  nextRunAt: z.int().nullable(),
  problem: z.string().nullable(),
  updatedAt: z.int(),
  zone: z.string(),
  latest: sessionRuleRunSchema.nullable(),
  openRun: sessionRuleRunSchema.nullable(),
});
export type SessionRuleDTO = z.infer<typeof sessionRuleSchema>;
const before = z.coerce.number().int().positive().optional();
export const sessionRulesInput = z
  .object({ id: id.optional(), before, ruleId: id.optional(), view: z.literal('clock').optional() })
  .refine((q) => !q.ruleId || (!!q.id && !q.before && !q.view), 'A rule preview needs its conversation');
export const sessionRuleRunsInput = conversationRef.extend({ ruleId: id, before, runId: id.optional() });
export const sessionRulesResult = z.object({
  now: z.int(),
  zone: z.string(),
  items: z.array(sessionRuleSchema),
  next: z.int().nullable(),
});
export const sessionRuleRunsResult = z.object({ items: z.array(sessionRuleRunSchema), next: z.int().nullable() });
