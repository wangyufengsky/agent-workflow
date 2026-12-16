import type { ProgressRecord } from '@aw/shared';
import { type Messages, receipt, startsWork, unconfirmedWrite } from '@aw/shared/context';
import { hash, object } from './wire.ts';

// 由相同的工具与实际动作参数对账；更换调用 ID、参数顺序或 Bash 显示标题不能重放。
export function actionKey(tool: string, input: unknown) {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (!object(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => !key.startsWith('__aw_') && (tool !== 'bash' || key !== 'description'))
        .map((key) => [key, sorted(value[key])]),
    );
  };
  return hash([tool, sorted(input)]);
}

// 新建协作要核对本轮全部历史，即使成功回执已移出窗口也不能重复派发。
// 其他普通续发只核对未决写入，恢复步则必须核对同意图的一切既有尝试。
export function recordedWrite(
  history: Messages,
  intent: string,
  tool: string,
  key: string,
  recovery: boolean,
  settledThrough: number,
) {
  const creation = startsWork(tool);
  const start = recovery || creation ? 0 : settledThrough;
  for (let i = history.length - 1; i >= start; i--) {
    const row = history[i];
    if (!row) continue;
    if (row.info.id === intent) return false;
    for (const part of row.parts) {
      if (part.type !== 'tool' || part.tool !== tool) continue;
      if (!recovery && !creation && !unconfirmedWrite(part)) continue;
      if (actionKey(tool, part.state.input) !== key) continue;
      if (recovery || !creation || receipt(part, hash).result !== 'failed') return true;
    }
  }
  return recovery;
}

// 清单和状态查询常在结果最外层附带本次采样信息。仅对这类查询忽略外层追踪字段，
// 记录里的时间、真实状态、游标和不同查询对象仍算证据。文件正文和写入回执始终保真。
const listing = /(?:^|_)(?:inventory|list_(?:files|directory|folders|entries|items|records)|get_(?:app_)?status)$/iu;
const tracking =
  /^(?:(?:checked|observed|generated|queried)_?at|timestamp|(?:request|trace|correlation)_?id|duration_?ms)$/iu;
function businessFields(input: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(input)
      .sort()
      .filter((k) => !tracking.test(k))
      .map((k) => [k, input[k]]),
  );
}
function observation(tool: string, input: Record<string, unknown>, output: string) {
  let result: unknown = output;
  if (/^\s*\{/u.test(output)) {
    try {
      const parsed: unknown = JSON.parse(output);
      if (object(parsed)) result = businessFields(parsed);
    } catch {
      // 外部工具也可返回以左括号开头的普通文本，保留其原文。
    }
  }
  const parameters = businessFields(input);
  delete parameters.description;
  return hash([actionKey(tool, parameters), result]);
}

export function progress(history: Messages, intent: string, prior?: ProgressRecord) {
  const state: ProgressRecord =
    prior?.intent === intent
      ? structuredClone(prior)
      : { intent, step: '', count: 0, seen: [], recovered: false, last: '', writes: 0 };
  const start = history.findLastIndex((m) => m.info.role === 'user') + 1;
  const step = history.findLast(
    (m, i) => i >= start && m.info.role === 'assistant' && m.parts.some((p) => p.type === 'tool'),
  );
  if (!step || step.info.id === state.step) return state;
  let advanced = false;
  for (const p of step.parts) {
    if (p.type !== 'tool' || (p.state.status !== 'completed' && p.state.status !== 'error')) continue;
    const action = receipt(p, hash);
    state.last = action.tool + ' / ' + action.code;
    if (action.result !== 'completed' || p.state.status !== 'completed') continue;
    // 查询时钟、同一目录的重复枚举和交替探测不产生新证据。
    const noise = /(?:^|_)(?:get_current_time|time|clock|list_session_targets|pwd|ls)$/i.test(p.tool);
    const waiting = p.tool.endsWith('_wait_for_sessions') && p.state.output.includes('"waitId"');
    // 即使结果相同，另一个文件或下一页的阅读也可证实新事实。忽略仅影响展示的参数。
    const input = p.state.input;
    const command = p.tool === 'bash' && typeof input.command === 'string' ? input.command.trim() : '';
    const probe = /^(?:date|pwd|ls)(?:\s+[\w%+./:\-=]+)*$/u.test(command);
    const reads = /(?:^|_)(?:read|read_file|read_attachment|recall|inspect_session_request|grep|glob)$/u.test(p.tool);
    const key =
      !action.write && listing.test(p.tool)
        ? observation(p.tool, input, p.state.output)
        : hash([p.tool, action.write || reads ? actionKey(p.tool, input) : null, p.state.output]);
    if (!noise && !probe && (!state.seen.includes(key) || waiting)) {
      advanced = true;
      if (action.write) state.writes++;
      state.seen.push(key);
      state.seen = state.seen.slice(-64);
    }
  }
  state.step = step.info.id;
  if (advanced) {
    state.count = 0;
    state.recovered = false;
  } else state.count++;
  return state;
}
export function feedback(s: ProgressRecord) {
  if (s.count === 3)
    return (
      'No verified progress in 3 steps (' + s.last + '). Check the goal, tool names, permissions and actual results.'
    );
  if (s.count === 5)
    return (
      'No progress in 5 steps (' + s.last + '). Use a different relevant capability, or report exactly what is blocked.'
    );
  if (s.count === 8)
    return 'One recovery step only. Reconcile the last verified action and make concrete progress or stop. Keep the requested deliverable and scope.';
  return '';
}
