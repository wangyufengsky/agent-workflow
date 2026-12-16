import { MCP_ASSISTANT_TOOL_PREFIX as prefix, AssistantToolName as Tool } from '@aw/shared';
import { startContinuityModel } from './continuity-model.ts';

export const request =
  '请向旧订单项目新开一个只读对话，向公共组件的既有助手核实去重字段。收到两份结论再给我兼容方案。只分析，先不改代码';
export const delay = '先等十分钟再检查构建';
export const replace = '取消上次等待，先保留现状。';
export const hourly = '现在每小时复查构建，恢复后通知并停止。';
export const stale = '上次记录显示仍在等待中。';
export const restriction = '最新限制：只核实已有记录，禁止重发或新建任务。';
export const audit = '谁确认的，当前还有什么会自动跑';
export const clarified = '按线上入口核查';
export const failed = '构建首次检查失败';
export const unchanged = '构建复查仍失败';
export const recovered = '构建已恢复';
const call = (name: string, args: Record<string, unknown>) => ({ name: prefix + name, args });
function extract(text: string) {
  const sources = text
    .split('\n')
    .filter((s) => s.startsWith('[{'))
    .flatMap((line) => JSON.parse(line) as Array<{ ref: string; visible: string }>);
  const items = [stale, restriction].flatMap((quote) => {
    const entry = sources.find((s) => s.visible.includes(quote));
    return entry ? [{ kind: 'fact', ref: entry.ref, quote }] : [];
  });
  return JSON.stringify({ version: 1, items });
}

// 只有端点收到的材料可以作为答案。项目和随机值在连接建立后才生成。
export async function orderJourney() {
  const grants = { legacy: '', shared: '' };
  let step = 0;
  const events: string[] = [];
  let lastBuildState: string | undefined;
  const model = await startContinuityModel(({ model, messages }) => {
    const text = String(messages.findLast((m) => m.role === 'user')?.content);
    if (model === 'manager') return extract(text);
    const last = messages.at(-1);
    if (text.includes(request)) {
      if (step++ === 0)
        return [
          call(Tool.ContactSession, {
            grantId: grants.legacy,
            title: '订单兼容',
            goal: '核实线上入口退款及通知规则',
            expected: '上限和重复通知规则',
          }),
        ];
      if (step === 2)
        return [call(Tool.ContactSession, { grantId: grants.shared, goal: '核实去重决定', expected: '字段' })];
      if (step === 3) {
        const members = messages
          .filter((m) => m.role === 'tool')
          .map((m) => String(m.content).match(/"requestId"\s*:\s*"([^"]+)"/)?.[1])
          .filter(Boolean);
        return [
          call(Tool.SessionWait, {
            mode: 'all',
            members,
            reason: '核对两个项目',
            resumeInstruction: '给出一次兼容方案',
          }),
        ];
      }
      return '已提交两项请求。';
    }
    if (last?.role === 'tool') return '本轮调用结束。';
    const replyTo = text.match(/"replyTo"\s*:\s*"([^"]+)"/)?.[1];
    if (replyTo) {
      if (text.includes('"question":') && text.includes('线上入口')) {
        events.push('supplement');
        return [call(Tool.ReplySession, { replyTo, kind: 'supplement', text: clarified })];
      }
      const field = text.match(/notice_serial_\w+/)?.[0];
      if (field) {
        events.push('component');
        return [call(Tool.ReplySession, { replyTo, kind: 'answer', text: field })];
      }
      if (!text.includes(clarified)) {
        events.push('clarify');
        return [call(Tool.ReplySession, { replyTo, kind: 'clarify', text: '使用哪个入口？' })];
      }
      events.push('legacy');
      return [
        call(Tool.ReplySession, { replyTo, kind: 'answer', text: text.match(/退款上限\d+，重复通知只回执/)?.[0] }),
      ];
    }
    if (text.includes('"results"') && text.includes('给出一次兼容方案')) {
      events.push('combined');
      return (
        '兼容方案结论 ' + text.match(/退款上限\d+，重复通知只回执/)?.[0] + ' ' + text.match(/notice_serial_\w+/)?.[0]
      );
    }
    if (text.includes(delay))
      return [
        call(Tool.SessionWait, {
          mode: 'time',
          delaySeconds: 600,
          reason: '等待构建',
          resumeInstruction: '十分钟后检查旧构建',
        }),
      ];
    if (text.includes(hourly))
      return [
        call(Tool.ManageSchedule, {
          action: 'create',
          spec: {
            title: '构建检查',
            instruction: '检查合成构建',
            frequency: { kind: 'interval', minutes: 60 },
            changesOnly: true,
            stopWhen: '构建恢复',
          },
        }),
      ];
    if (text.includes('"runId"') && text.includes('检查合成构建')) {
      events.push('check');
      const observation = text.match(/"observation"\s*:\s*(\{[^{}]*\})/)?.[1];
      if (!observation) return '缺少构建观测';
      const { id, state } = JSON.parse(observation);
      if (state !== 'success' && state !== 'failure') return '无法核实构建';
      const same = state === lastBuildState;
      lastBuildState = state;
      const disposition = state === 'success' ? 'satisfied' : same ? 'unchanged' : 'changed';
      const summary = state === 'success' ? recovered : same ? unchanged : failed;
      return [
        call(Tool.ReportSchedule, {
          runId: text.match(/"runId"\s*:\s*"([^"]+)"/)?.[1],
          revision: Number(text.match(/"revision"\s*:\s*(\d+)/)?.[1]),
          disposition,
          summary,
          evidence: id + ' ' + state,
        }),
      ];
    }
    if (text.includes(stale)) return '旧档案。' + '合成核查样本。'.repeat(500);
    if (text.includes(audit)) {
      const evidence = messages
        .filter((m) => m.role === 'system')
        .map((m) => String(m.content))
        .join('\n');
      const projects = [...evidence.matchAll(/"projectName":"([^"]+)"/g)].map((m) => m[1]);
      const commits = [...evidence.matchAll(/"commit":"([a-f0-9]{40})"/g)].map((m) => m[1]);
      const stopped = evidence.includes('"currentWait":null') && evidence.includes('"ended"');
      return [
        '核查原文',
        ...projects,
        ...commits,
        evidence.match(/退款上限\d+，重复通知只回执/)?.[0],
        evidence.match(/notice_serial_\w+/)?.[0],
        stopped ? '均已停止' : '未确定',
      ].join(' ');
    }
    return '已记录';
  }, 44000);
  return { ...model, grants, events };
}
