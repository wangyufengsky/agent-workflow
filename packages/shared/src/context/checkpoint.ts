import type { ActionReceipt, WindowCheckpoint, WindowIndexEntry } from '../contracts/api/window.ts';
import { publicText, sensitiveContext } from './evidence.ts';
import { CHECKPOINT_VERSION } from './limits.ts';
import { hasModelContent, type Messages } from './messages.ts';

type Digest = (value: unknown) => string;
type Row = Messages[number];
type Tool = Extract<Row['parts'][number], { type: 'tool' }>;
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
  // 当前 user 由发送层单独保护。只有空的超窗错误时沿用上次交接，实际动作仍须记账。
  if (!manual && end === user + 1) end = Math.max(through, user);
  for (let i = through; i < end; i++) {
    const row = history[i];
    if (row && (hasModelContent(row) || row.parts.some((p) => p.type === 'tool'))) return end;
  }
  return through;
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
          ? [p.state.output, canonical(p.state.attachments ?? []), p.state.time?.compacted, p.state.metadata?.exit]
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
export function prefixDigest(history: Messages, end: number, hash: Digest, prior?: WindowCheckpoint) {
  let digest = prior?.digest ?? '';
  for (const m of history.slice(prior?.through ?? 0, end)) {
    if (!closed(m)) return;
    digest = hash([digest, revision(m, hash)]);
  }
  return digest;
}
// 已验证的前缀可复用。水位以后的消息仍在本轮原文中，只有被管理员读过的修订是摘要的依赖。
export function verifyPrefix(history: Messages, prior: WindowCheckpoint, hash: Digest, verified?: string) {
  return (
    history[prior.through - 1]?.info.id === prior.last &&
    history[0]?.info.id === prior.first &&
    (prior.digest === verified || prior.digest === prefixDigest(history, prior.through, hash)) &&
    prior.recent.every(({ seq, digest }) => {
      const row = history[seq - 1];
      return row && revision(row, hash) === digest;
    })
  );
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
// OC1 的 completed 只表示工具返回了。非零退出前可能已写入，标准输出不能证明成败。
export function unconfirmedWrite(p: Tool, write = writeAction(p.tool, p.state.input)) {
  if (!write) return false;
  if (p.state.status === 'completed') return p.tool === 'bash' && p.state.metadata?.exit !== 0;
  return p.state.status !== 'error' || !startsWork(p.tool);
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
export function toolOutcome(p: Tool, write = writeAction(p.tool, p.state.input)) {
  return unconfirmedWrite(p, write) ? 'unknown' : failedResult(p, toolResult(p)) ? 'failed' : 'completed';
}
export function receipt(p: Tool): ActionReceipt {
  const result = toolResult(p);
  const write = writeAction(p.tool, p.state.input);
  const outcome = toolOutcome(p, write);
  return {
    messageId: p.messageID,
    partId: p.id,
    callId: p.callID,
    tool: p.tool,
    object: objectLabel(p.state.input),
    result: outcome,
    write,
    code:
      outcome === 'unknown'
        ? 'unconfirmed'
        : outcome === 'failed'
          ? (result.match(/\b[A-Z][A-Z_]{3,35}\b/u)?.[0] ?? 'tool_error')
          : 'ok',
  };
}
// 只有 AW 组装消息时写入的坐标能区分原话和资料。旧存量消息没有坐标时使用完整正文。
export function authoredText(
  role: Messages[number]['info']['role'],
  part: Extract<Messages[number]['parts'][number], { type: 'text' }>,
) {
  const { text } = part;
  const range: unknown = role === 'user' ? part.metadata?.awUserRange : undefined;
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
export function textFragments(role: Row['info']['role'], part: Extract<Row['parts'][number], { type: 'text' }>) {
  if (part.ignored || part.synthetic) return [];
  const { text, start } = authoredText(role, part);
  return publicText(text, role === 'user')
    .filter((f) => f.text.trim())
    .map((f) => ({
      text: f.text,
      offset: f.offset + start,
    }));
}
export function visibleText(role: Row['info']['role'], part: Extract<Row['parts'][number], { type: 'text' }>) {
  return textFragments(role, part)
    .map((f) => f.text)
    .join('…');
}

// 试算与提交使用同一份动作回执规则。试算不构造历史索引，也不扫描正文。
export function actionReceipts(history: Messages, end: number, prior?: WindowCheckpoint) {
  const actions = prior?.actions.slice() ?? [];
  let writes = prior?.writes ?? 0,
    failures = prior?.failures ?? 0,
    unknown = prior?.unknown ?? 0;
  for (const row of history.slice(prior?.through ?? 0, end)) {
    for (const part of row.parts) {
      if (part.type !== 'tool') continue;
      const a = receipt(part);
      actions.push(a);
      if (a.write && a.result === 'completed') writes++;
      if (a.result === 'failed') failures++;
      if (a.result === 'unknown') unknown++;
    }
  }
  // 未知写入拥有单独的核对位置，不能被后续成功批次挤掉。完整来源仍按索引逐条回查。
  const pending = actions.filter((a) => a.result === 'unknown');
  const preserve = actions.filter((a) => a.result !== 'unknown' && (a.write || a.result === 'failed')).slice(-6);
  const keep = new Set([...pending.slice(0, 1), ...pending.slice(-8), ...preserve, ...actions.slice(-recentActions)]);
  return { writes, failures, unknown, actions: actions.filter((action) => keep.has(action)) };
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
  const counts = prior ? { ...prior.counts } : { history: 0, receipt: 0, restricted: 0 };
  let prefix = prior?.digest ?? '';
  let parts = prior?.parts ?? 0;
  const index: WindowIndexEntry[] = [];
  for (let i = prior?.through ?? 0; i < end; i++) {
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
    const disposition = m.parts.some((p) => p.type === 'tool')
      ? 'receipt'
      : m.info.role === 'user' && !actual
        ? 'restricted'
        : m.parts.some((p) => p.type === 'text' && textFragments(m.info.role, p).length)
          ? 'history'
          : 'restricted';
    const digest = revision(m, hash);
    prefix = hash([prefix, digest]);
    parts += m.parts.length;
    counts[disposition]++;
    index.push({
      seq,
      id: m.info.id,
      digest,
      role: m.info.role,
      disposition,
      parts: m.parts.map((p) => ({ id: p.id, kind: p.type })),
    });
  }
  const state: WindowCheckpoint = {
    version: CHECKPOINT_VERSION,
    generation: parent + 1,
    parent,
    through: end,
    first: prior?.first ?? root.info.id,
    last: target.info.id,
    digest: prefix,
    counts,
    parts,
    recent: prior?.recent.filter((r) => r.seq > end) ?? [],
    ...actionReceipts(history, end, prior),
  };
  return { state, index };
}
