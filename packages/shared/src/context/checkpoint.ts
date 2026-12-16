import type { ActionReceipt, SourceAnchor, WindowCheckpoint, WindowIndexEntry } from '../contracts/api/window.ts';
import { restriction, sensitiveContext, statements } from './evidence.ts';
import { CHECKPOINT_VERSION } from './limits.ts';
import type { Messages } from './messages.ts';
import { userPassages } from './passages.ts';

type Digest = (value: unknown) => string;
type Row = Messages[number];
type Tool = Extract<Row['parts'][number], { type: 'tool' }>;
const evidenceLimit = 18;
const isEvidence = (a: SourceAnchor) => a.kind === 'fact' || a.kind === 'open' || a.kind === 'native';
const recentActions = 10;
export function closed(m: Row) {
  return (
    (m.info.role === 'user' || m.info.time.completed !== undefined || !!m.info.error) &&
    !m.parts.some((p) => p.type === 'tool' && (p.state.status === 'pending' || p.state.status === 'running'))
  );
}
export function closedThrough(history: Messages, manual = false, through = 0) {
  let end = through;
  for (; end < history.length; end++) {
    const row = history[end];
    if (!row || !closed(row)) break;
  }
  const user = history.findLastIndex((m) => m.info.role === 'user');
  // 当前 user 不单独归档，但已闭合的后续批次可以越过它。发送层始终另外保护正在执行的指令。
  return !manual && end === user + 1 ? Math.max(through, user) : end;
}
// Bun 钩子与 HTTP SDK 的对象键顺序、计费元数据可能不同。只哈希会影响证据的字段。
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonical(v)]),
  );
}
function stablePart(p: Row['parts'][number]) {
  switch (p.type) {
    case 'text':
      return [
        p.id,
        p.type,
        p.text,
        !!p.synthetic,
        !!p.ignored,
        ...(p.metadata?.awUserRange === undefined ? [] : [canonical(p.metadata.awUserRange)]),
      ];
    case 'tool':
      return [
        p.id,
        p.type,
        p.callID,
        p.tool,
        p.state.status,
        canonical(p.state.input),
        p.state.status === 'completed'
          ? [p.state.output, canonical(p.state.attachments ?? []), p.state.time?.compacted]
          : p.state.status === 'error'
            ? p.state.error
            : null,
      ];
    case 'file':
      return [p.id, p.type, p.url, p.mime, p.filename];
    case 'step-start':
    case 'step-finish':
    case 'reasoning':
      return [p.id, p.type];
    default:
      return [p.id, p.type, canonical(p)];
  }
}
export function revision(m: Row, hash: Digest) {
  return hash([m.info.sessionID, m.info.id, m.info.role, closed(m), m.parts.map(stablePart)]);
}
export function verifyPrefix(history: Messages, prior: WindowCheckpoint, hash: Digest) {
  if (history[prior.through - 1]?.info.id !== prior.last || history[0]?.info.id !== prior.first) return false;
  let digest = '';
  for (const m of history.slice(0, prior.through)) {
    if (!closed(m)) return false;
    digest = hash([digest, revision(m, hash)]);
  }
  return prior.digest === digest;
}
// 这些调用的成功回执代表已经启动的业务工作，重复同一请求会创建新对象或再次投递。
export function startsWork(tool: string) {
  return /^agent-workflow-app_(?:knowledge_ask|knowledge_followUp|delegate_work|decks_create|tasks_create|contact_session)$/u.test(
    tool,
  );
}
export function writeAction(tool: string, input?: unknown) {
  if (startsWork(tool)) return true;
  const action = input && typeof input === 'object' && 'action' in input ? input.action : undefined;
  if (tool === 'agent-workflow-app_check_session_task') return action === 'save';
  if (tool === 'agent-workflow-app_manage_session_schedule') return action !== 'list';
  if (/^agent-workflow-app_(?:report_schedule_result|cancel_session_work|wait_for_sessions)$/.test(tool)) return true;
  return /(?:^|_)(?:write|save|edit|multiedit|apply_patch|append|create|update|delete|send|run|contact|delegate|reply|manage|submit|publish|commit|push|bash)(?:_|$)/iu.test(
    tool,
  );
}
function objectLabel(input: Record<string, unknown>) {
  for (const key of ['filePath', 'path', 'buildId', 'taskId', 'requestId', 'offset', 'page', 'id']) {
    const value = input[key];
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const label = String(value).split(/[\\/]/).at(-1);
    if (label && label.length <= 96 && !sensitiveContext.test(label) && /^[\p{L}\p{N}_. -]+$/u.test(label))
      return label;
  }
  return '';
}
function toolResult({ state }: Tool) {
  return state.status === 'completed' ? state.output : state.status === 'error' ? state.error : '';
}
// 写入前只判定结果，不为同一意图下每份历史回执重复序列化参数和全文。
export function unconfirmedWrite(p: Tool, write = writeAction(p.tool, p.state.input)) {
  return (
    write &&
    (p.state.status === 'pending' ||
      p.state.status === 'running' ||
      /timeout|timed out|interrupted|cancelled|aborted|disconnect|超时|中断|待核实/iu.test(toolResult(p)))
  );
}
// 工具终态与所读材料的业务状态分开判断。读取失败日志本身是一次成功取证，
// 只认 SDK 报错或结果对象自身的失败字段，不在源码、日志或嵌套记录内搜状态。
function failedResult(p: Tool, result: string) {
  if (p.state.status === 'error') return true;
  if (p.state.status !== 'completed' || p.tool === 'read' || p.tool === 'grep' || p.tool === 'glob') return false;
  if (!/^\s*\{/u.test(result)) return false;
  try {
    const data: unknown = JSON.parse(result);
    if (!data || typeof data !== 'object') return false;
    if (('isError' in data && data.isError === true) || ('failed' in data && data.failed === true)) return true;
    // 请求详情的 status 描述被查询的请求。查看已失败的请求仍是有效操作。
    if (p.tool === 'agent-workflow-app_inspect_session_request' || !('status' in data)) return false;
    return data.status === 'error' || data.status === 'failed' || data.status === 'blocked';
  } catch {
    return false;
  }
}
export function receipt(p: Tool, hash: Digest): ActionReceipt {
  const result = toolResult(p);
  const write = writeAction(p.tool, p.state.input);
  const unknown = unconfirmedWrite(p, write);
  const failed = failedResult(p, result);
  return {
    messageId: p.messageID,
    partId: p.id,
    callId: p.callID,
    tool: p.tool,
    object: objectLabel(p.state.input),
    result: unknown ? 'unknown' : failed ? 'failed' : 'completed',
    write,
    proof: hash([p.state.input, result]),
    code: unknown ? 'unconfirmed' : failed ? (result.match(/\b[A-Z][A-Z_]{3,35}\b/u)?.[0] ?? 'tool_error') : 'ok',
  };
}
// 只有 AW 组装消息时写入的坐标能区分原话和资料。普通历史文字仍按整段分析。
function authoredText(text: string, range: unknown) {
  if (range === undefined) return { text, start: 0 };
  if (typeof range === 'object' && range && 'start' in range && 'end' in range) {
    const { start, end } = range;
    if (
      typeof start === 'number' &&
      typeof end === 'number' &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      end >= start &&
      end <= text.length
    )
      return { text: text.slice(start, end), start };
  }
  throw new Error('Invalid user text range');
}
function coordinates(m: Row, seq: number, user: boolean, goal: boolean, prior: SourceAnchor[]) {
  const anchors: SourceAnchor[] = [];
  // 目标、限制与明确更正单独保留，不占用普通事实的名额。
  let evidenceCount = 0;
  if (!user && m.info.role === 'user') return anchors;
  for (const p of m.parts) {
    if (p.type !== 'text' || p.ignored || p.synthetic) continue;
    // 仅真实用户原话按范围提取，助手文本的敏感部件整段排除。
    const source = authoredText(p.text, user ? p.metadata?.awUserRange : undefined);
    if (!user && sensitiveContext.test(source.text)) continue;
    for (const passage of user ? userPassages(source.text) : [{ start: 0, text: source.text }]) {
      let offset = source.start + passage.start;
      for (const text of statements(passage.text)) {
        const start = p.text.indexOf(text, offset);
        offset = start + text.length;
        if (sensitiveContext.test(text)) continue;
        const update = user && /(?:更正|改为|撤销|以.+为准|correction|revoke)/iu.test(text);
        const kind: SourceAnchor['kind'] | undefined =
          user && restriction(text)
            ? 'constraint'
            : update
              ? 'correction'
              : goal && user && !anchors.some((a) => a.kind === 'goal') && text.length <= 2048
                ? 'goal'
                : m.info.role === 'assistant' && m.info.summary && text.length <= 1200
                  ? 'native'
                  : text.length <= 600 &&
                      /(?:核实|事实|上限|提交|版本|确认|等待|检查|项目|决定|结论|已停|已取消|限制|状态|禁止|尚未|不允许|未核实|参考|终止|停止|撤销|下一步|完成|待办|剩余|上次|ID[：: ]|build |commit |result |version )/iu.test(
                        text,
                      )
                    ? /待|未[知核确]/u.test(text)
                      ? 'open'
                      : 'fact'
                    : undefined;
        if (!kind) continue;
        const a: SourceAnchor = { seq, messageId: m.info.id, partId: p.id, start, length: text.length, kind };
        if (isEvidence(a) && evidenceCount >= evidenceLimit) continue;
        const previous = anchors.at(-1);
        if (
          !user &&
          previous &&
          previous.partId === p.id &&
          previous.start + previous.length === start &&
          previous.length + a.length <= 600
        ) {
          previous.length += a.length;
          continue;
        }
        if (!prior.some((b) => b.messageId === a.messageId && b.partId === a.partId && b.start === a.start)) {
          anchors.push(a);
          if (isEvidence(a)) evidenceCount++;
        }
      }
    }
  }
  return anchors;
}
export function anchorText(history: Messages, a: SourceAnchor) {
  const p = history[a.seq - 1]?.parts.find((p) => p.id === a.partId);
  return p?.type === 'text' ? p.text.slice(a.start, a.start + a.length) : '';
}
function reconcile(history: Messages, items: SourceAnchor[], next: SourceAnchor[]) {
  for (const a of next) {
    // 只有真实用户同一对象的显式字段更正能替换旧值。其他冲突保留两条原句。只接受不带其他分句的简单标量更正。
    const key = (s: string) =>
      s
        .replace(/^(?:最新)?更正[：:]\s*/u, '')
        .match(/^([^。，、；,;：:\n]{1,64}?)(?:改为|更改为|设为|为|=|：)\s*[a-zA-Z0-9_.-]+[。.]?$/u)?.[1]
        ?.trim();
    const text = anchorText(history, a);
    if (a.kind === 'correction' || (a.kind === 'constraint' && /^(?:最新)?更正[：:]/u.test(text))) {
      const field = key(text);
      const old =
        field &&
        items.findLast(
          (b) =>
            !b.supersededBy &&
            b.seq < a.seq &&
            history[b.seq - 1]?.info.role === 'user' &&
            b.kind !== 'constraint' &&
            key(anchorText(history, b)) === field,
        );
      if (old) {
        old.supersededBy = a.seq;
        a.replaces = old.seq;
      }
    }
    items.push(a);
  }
}
/** 水位按原始序号而非 ID 比较。只处理新增单元，保存互斥去向及原文坐标，不复制大参数和输出。 */
export function checkpoint(
  history: Messages,
  end: number,
  userIds: ReadonlySet<string>,
  hash: Digest,
  parent: number,
  prior?: WindowCheckpoint,
) {
  const root = history[0];
  const target = history[end - 1];
  if (!root || !target || end <= (prior?.through ?? 0)) return;
  const state: WindowCheckpoint = prior
    ? structuredClone(prior)
    : {
        version: CHECKPOINT_VERSION,
        generation: 0,
        parent,
        through: 0,
        first: root.info.id,
        last: root.info.id,
        digest: '',
        counts: { history: 0, receipt: 0, pinned: 0, restricted: 0 },
        parts: 0,
        anchors: [],
        actions: [],
        writes: 0,
        failures: 0,
        unknown: 0,
      };
  const index: WindowIndexEntry[] = [];
  for (let i = state.through; i < end; i++) {
    const m = history[i];
    if (
      !m ||
      m.info.sessionID !== root.info.sessionID ||
      !closed(m) ||
      m.parts.some((p) => p.sessionID !== root.info.sessionID || p.messageID !== m.info.id)
    )
      return;
    const seq = i + 1;
    const actual = m.info.role === 'user' && userIds.has(m.info.id);
    const pins = coordinates(m, seq, actual, !state.anchors.some((a) => a.kind === 'goal'), state.anchors);
    reconcile(history, state.anchors, pins);
    const actions = m.parts.flatMap((p) => (p.type === 'tool' ? [receipt(p, hash)] : []));
    for (const a of actions) {
      if (a.write && a.result === 'completed') state.writes++;
      if (a.result === 'failed') state.failures++;
      if (a.result === 'unknown') state.unknown++;
    }
    state.actions.push(...actions);
    const disposition = actions.length
      ? 'receipt'
      : pins.length
        ? 'pinned'
        : m.parts.some((p) => p.type === 'text' && !p.ignored && !sensitiveContext.test(p.text))
          ? 'history'
          : 'restricted';
    const digest = revision(m, hash);
    state.digest = hash([state.digest, digest]);
    state.parts += m.parts.length;
    state.counts[disposition]++;
    index.push({
      seq,
      id: m.info.id,
      digest,
      role: m.info.role,
      disposition,
      parts: m.parts.map((p) => ({ id: p.id, kind: p.type })),
    });
  }
  state.through = end;
  state.last = target.info.id;
  state.generation = parent + 1;
  state.parent = parent;
  const facts = state.anchors.filter(isEvidence);
  const drop = new Set(facts.slice(0, -evidenceLimit));
  state.anchors = state.anchors.filter((a) => !drop.has(a));
  // 未知写入拥有单独的核对位置，不能被后续成功批次挤掉。完整来源仍按索引逐条回查。
  const pending = state.actions.filter((a) => a.result === 'unknown');
  const preserve = state.actions.filter((a) => a.result !== 'unknown' && (a.write || a.result === 'failed')).slice(-6);
  const keep = new Set([
    ...pending.slice(0, 1),
    ...pending.slice(-8),
    ...preserve,
    ...state.actions.slice(-recentActions),
  ]);
  state.actions = state.actions.filter((action) => keep.has(action));
  return { state, index };
}
