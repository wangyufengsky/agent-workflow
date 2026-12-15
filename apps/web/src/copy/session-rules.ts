import {
  type RuleFrequency,
  RuleRunStatus,
  type ScheduleRunTrigger,
  type SessionRuleDTO,
  SessionRuleStatus as State,
} from '@aw/shared';
import { formatDateTime, formatDateTimeSeconds } from './common.ts';
import { workReason } from './continuity.ts';
import { frequencyText } from './schedules.ts';

export const RULES_COPY = {
  action: {
    create: '新建定时任务',
    edit: '修改定时任务',
    pause: '暂停定时任务',
    resume: '恢复定时任务',
    delete: '删除定时任务',
    run: '试跑一次',
    stop: '停止本次检查',
  },
  missingRun: '这条运行记录已不可用，原结论仍保留在对话中。',
  review: '核对并编辑规则',
  ruleId: (id: string, n?: number) => '任务 ' + id.slice(0, 8) + ' · 第 ' + n + ' 版',
  title: '定时任务',
  all: '全部定时任务',
  allTab: '全部',
  chats: '会话',
  workflows: '固定流程',
  chatHeading: '会话定时任务',
  workflowHeading: '固定流程定时',
  chatTab: '当前对话的定时任务',
  help: '会话检查会把结论带回原对话。固定流程按计划创建普通任务。',
  empty: '当前对话没有定时任务',
  emptyAll: '还没有会话定时任务',
  create: '新建定时任务',
  edit: '编辑任务',
  createAction: '创建',
  back: '回到原对话',
  editorHelp: '可检查当前时间、Git 状态和近期任务状态。检查不会修改文件。',
  clockHelp: '只检查当前时间和时区，不会读取项目或修改文件。',
  unknownProject: '暂未确认项目归属。检查不会修改文件。',
  owner: '回到当前对话',
  withoutProject: '未关联项目',
  name: '任务名称',
  instruction: '执行内容',
  placeholder: '要核对什么，何时通知你？',
  repeat: '重复方式',
  kind: {
    delay: '仅一次 · 延迟',
    at: '仅一次 · 指定时间',
    minutes: '每 N 分钟',
    hours: '每 N 小时',
    daily: '每天',
    weekly: '每周',
  },
  unit: { seconds: '秒', minutes: '分钟', hours: '小时', days: '天' },
  at: '运行时间',
  amount: '间隔',
  unitLabel: '延迟单位',
  days: '重复日期',
  advanced: '结束条件与通知',
  until: '结束时间',
  limit: '最多执行次数',
  unlimited: '不限',
  continuous: '持续运行，直到暂停',
  notify: '仅变化时通知',
  stopWhen: '满足以下条件时停止',
  conditionHint: '例如，工作区干净时报告提交号并停止。',
  ends: '停止条件由本次检查根据证据判断。应用强制执行时间与次数上限。',
  offline: '应用退出期间不运行，重新打开最多补一次。',
  plan: '下次',
  resumeHint: '恢复后从当前时间重新计算，暂停期间不补跑。',
  edited: '保存修改后，按新计划重新计次。已开始的检查按旧计划收尾。',
  stale: '规则已更新。当前草稿已保留，请刷新后核对。',
  refresh: '刷新规则',
  noTime: '运行时间必须晚于现在，且早于结束时间。',
  invalid: '请补全任务名称、执行内容和有效时间。每周至少选一天。',
  check: '检查一次',
  manual: '手动试跑',
  manualHint: '试跑不计入次数。满足停止条件时也会结束规则。',
  pause: '暂停',
  resume: '恢复',
  remove: '删除任务',
  stop: '停止本次',
  runHistory: '运行记录',
  emptyHistory: '还没有执行记录',
  pauseNotice: '本次检查可以收尾，暂停后不会再自动开始。',
  deleteBody: '删除后不再执行待发检查，已开始的检查可以收尾。已发回对话的结论将保留。',
  stopBody: '取消这次检查。已送出的自动检查会计入次数，中断后需手动恢复计划。',
  pleaseWait: '等待当前会话可用',
  record: '最近一次',
  pending: '待发',
  running: '正在检查',
  more: '更多操作',
  evidence: '依据',
  open: '查看记录',
  due: '计划',
  start: '开始',
  end: '结束',
  notStarted: '未运行',
  unmeasured: '暂无测量',
  propose: '修改后确认',
  approve: '确认并执行',
  proposal: '确认会话定时规则',
  policy: '只允许当前对话按以下范围检查，不授予文件写入、命令或其他操作权限。',
  calendar: '本地时间',
  load: '更早的记录',
  openTask: '打开任务',
  zone: (zone: string) => `时区 · ${zone}`,
  changes: (used: number, max?: number) => (max ? `已执行 ${used}/${max} 次` : `已执行 ${used} 次`),
  missed: (n: number) => `错过 ${n} 次，合并检查 1 次`,
  revision: (n: number) => `版本 ${n}`,
  atTime: (t: number) => `仅一次 · ${formatDateTimeSeconds(t)}`,
};
export const RUN_STATUS = {
  pending: '待发',
  running: '正在检查',
  unchanged: '没变化',
  changed: '有变化',
  satisfied: '满足停止条件',
  blocked: '需要处理',
  failed: '检查失败',
  interrupted: '已中断',
  cancelled: '已取消',
  skipped: '跳过',
  expired: '已过期',
} satisfies Record<RuleRunStatus, string>;
export const TRIGGER = { manual: '手动试跑', on_time: '按时', catch_up: '补跑' } satisfies Record<
  ScheduleRunTrigger,
  string
>;
export function describeRule(f: RuleFrequency) {
  if (f.kind === 'once') return f.at ? RULES_COPY.atTime(Date.parse(f.at)) : `延迟 ${f.delaySeconds} 秒`;
  if (f.kind === 'interval') return f.minutes % 60 === 0 ? `每 ${f.minutes / 60} 小时` : `每 ${f.minutes} 分钟`;
  return frequencyText(f);
}
export function ruleSummary(r: SessionRuleDTO) {
  const problem = r.problem ? workReason(r.problem) : '';
  if (r.status === State.Deleted) return RULES_COPY.remove;
  if (r.status === State.Ended) return ['已结束', problem].filter(Boolean).join(' · ');
  if (r.status === State.Paused) return ['已暂停', r.problem === 'paused' ? '' : problem].filter(Boolean).join(' · ');
  if (r.openRun?.status === RuleRunStatus.Pending) return RULES_COPY.pleaseWait;
  if (r.openRun?.status === RuleRunStatus.Running) return RULES_COPY.running;
  if (r.nextRunAt !== null) return RULES_COPY.plan + ' ' + formatDateTime(r.nextRunAt);
  if (r.spec.endAt) return RULES_COPY.until + ' ' + formatDateTime(r.spec.endAt);
  return RULES_COPY.pending;
}
