import { createHash } from 'node:crypto';
import { type SummaryCitation, type SummaryManifest, summaryFactKind } from '@aw/shared';
import { eligible, type Messages, SUMMARY_LABEL } from '@aw/shared/context';
import { z } from 'zod';

export const MAX_SUMMARY_CHARS = 4000;
export const MIN_SOURCE_BYTES = 1024;
const limit = 192 * 1024;
export type Candidate = SummaryManifest & { summaryText: string; uptoMessageId: string };
type Source = {
  ref: string;
  messageId: string;
  partId: string;
  visible: string;
  offset?: number;
  role: 'user' | 'assistant';
};
type Frozen = {
  root: string | null;
  source: string;
  covered: string[];
  digest: string;
  anchors: Map<string, Source>;
  newIds: Set<string>;
  replacedBytes: number;
};
const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const sensitiveContext =
  /\b(?:bearer\s+\S+|(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[\dA-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+))|-----BEGIN [^-\n]*PRIVATE KEY|(?:password|passwd|secret|credential|token|api[-_ ]?key|access[-_ ]?key|authorization|cookie|密码|密钥|令牌)["']?\s*[:=]\s*\S+|:\/\/[^\s/]+:[^\s/]+@|[?&](?:sig|signature|auth|key|code)=|(?:^|[/\\])(?:\.env|\.ssh|\.aws|\.npmrc|credentials|id_rsa)(?:\b|$)|<\/?(?:think|analysis|reasoning)>/iu;
const safeTool = new Set(['read', 'grep', 'glob']);

// 只把允许回查的可见文字送到独立角色。整批不合格就保留在原处。输入、元数据和隐藏推理不进源包。
const untrusted = sensitiveContext;
function sources(m: Messages[number], index: number) {
  if (!eligible(m)) return [];
  const out: Source[] = [];
  for (const [j, p] of m.parts.entries()) {
    let visible: string;
    if (p.type === 'text') visible = p.text;
    else if (p.type === 'tool' && p.state.status === 'completed') {
      if (
        !safeTool.has(p.tool) ||
        untrusted.test(JSON.stringify(p.state.input)) ||
        untrusted.test(JSON.stringify(p.state.metadata))
      )
        return [];
      visible = p.state.output;
    } else continue;
    if (untrusted.test(visible) || visible.includes(SUMMARY_LABEL) || !p.id) return [];
    if (visible.trim())
      out.push({
        ref: 'm' + (index + 1) + 'p' + (j + 1),
        messageId: m.info.id,
        partId: p.id,
        visible,
        role: m.info.role,
      });
  }
  return out;
}
function manifestDigest(history: Messages, covered: string[], citations: string[]) {
  const required = new Set([...covered, ...citations]);
  const values = [];
  for (const [index, m] of history.entries()) {
    if (!required.delete(m.info.id)) continue;
    const parts = sources(m, index);
    if (!parts.length) return;
    values.push([index, m.info.sessionID, parts]);
  }
  return required.size ? undefined : digest(values);
}
export function matchesSource(history: Messages, candidate: SummaryManifest) {
  if (candidate.version !== 1 || history.some((m) => m.info.sessionID !== history[0]?.info.sessionID)) return false;
  const required = new Set([...candidate.covered, ...(candidate.root ? [candidate.root] : [])]);
  if (manifestDigest(history, candidate.covered, candidate.root ? [candidate.root] : []) !== candidate.digest)
    return false;
  return candidate.references.every((cite) => {
    if (!required.has(cite.messageId) || untrusted.test(cite.quote)) return false;
    const index = history.findIndex((m) => m.info.id === cite.messageId);
    const message = history[index];
    const part = message && sources(message, index).find((p) => p.partId === cite.partId);
    if (!part?.visible.includes(cite.quote)) return false;
    return (
      cite.offset === undefined ||
      Array.from(part.visible)
        .slice(cite.offset, cite.offset + Array.from(cite.quote).length)
        .join('') === cite.quote
    );
  });
}
function protectedTail(history: Messages) {
  const user = history.findLastIndex((m) => m.info.role === 'user');
  const reply = history.findLastIndex((m) => m.info.role === 'assistant' && m.info.time.completed !== undefined);
  return Math.min(user, reply);
}
// 前一版只继承已核验的引用。新来源按物理会话顺序冻结，超大单条保留原文，预算内只在完整回复处切断。
export function freezeSource(history: Messages, budget: number, previous?: Candidate): Frozen | undefined {
  const cap = Math.min(limit, budget);
  if (history.some((m) => m.info.sessionID !== history[0]?.info.sessionID)) return;
  if (cap < MIN_SOURCE_BYTES || (previous && !matchesSource(history, previous))) return;
  const priorEnd = previous ? history.findIndex((m) => m.info.id === previous.uptoMessageId) : -1;
  const last = protectedTail(history);
  const first = history.findIndex((m) => m.info.role === 'user');
  const tool = history.findLastIndex((m) => m.parts.some((p) => p.type === 'tool'));
  const lines: string[] = [];
  const anchors = new Map<string, Source>();
  let size = 0;
  function add(parts: Source[], previousKind?: SummaryCitation['kind']) {
    if (!parts.length) return false;
    const line = JSON.stringify(
      parts.map(({ ref, role, visible, messageId, partId }) => ({
        ref,
        role,
        messageId,
        partId,
        visible,
        previousKind,
      })),
    );
    const bytes = Buffer.byteLength(line) + 1;
    if (size + bytes > cap) return false;
    lines.push(line);
    size += bytes;
    for (const part of parts) anchors.set(part.ref, part);
    return true;
  }
  for (const [ordinal, cite] of (previous?.references ?? []).entries()) {
    const index = history.findIndex((m) => m.info.id === cite.messageId);
    const m = history[index];
    const part = m && sources(m, index).find((p) => p.partId === cite.partId);
    if (!part?.visible.includes(cite.quote)) return;
    // 同一段可有多条相关摘录，每条单独寻址。模型只能继承此摘录内的文字。
    const ref = anchors.has(part.ref) ? part.ref + 'q' + (ordinal + 1) : part.ref;
    const offset = cite.offset ?? Array.from(part.visible.slice(0, part.visible.indexOf(cite.quote))).length;
    if (!add([{ ...part, ref, visible: cite.quote, offset }], cite.kind)) return;
  }
  const root = history[first];
  if (root && !previous) {
    const goal = sources(root, first);
    if (Buffer.byteLength(JSON.stringify(goal)) < cap / 3) add(goal);
  }
  const ids: string[] = [];
  let end = 0,
    lineEnd = 0,
    fresh = 0,
    replacedBytes = 0;
  for (let i = priorEnd + 1; i < last; i++) {
    const m = history[i];
    if (!m || i === tool || i === first) continue;
    const parts = sources(m, i);
    if (!parts.length) continue;
    if (!add(parts)) {
      if (Buffer.byteLength(JSON.stringify(parts)) > cap) continue;
      break;
    }
    ids.push(m.info.id);
    fresh += parts.reduce((n, p) => n + Buffer.byteLength(p.visible), 0);
    if (m.info.role === 'assistant' && fresh >= MIN_SOURCE_BYTES) {
      replacedBytes = fresh;
      end = ids.length;
      lineEnd = lines.length;
    }
  }
  if (!end) return;
  const newIds = new Set(ids.slice(0, end));
  const covered = [...(previous?.covered ?? []), ...newIds];
  const rootId = root?.info.id;
  for (const [key, part] of anchors)
    if (
      !newIds.has(part.messageId) &&
      part.messageId !== rootId &&
      !previous?.references.some((c) => c.messageId === part.messageId)
    )
      anchors.delete(key);
  const pinned =
    previous?.root ?? (rootId && [...anchors.values()].some((p) => p.messageId === rootId) ? rootId : null);
  const hash = manifestDigest(history, covered, pinned ? [pinned] : []);
  if (!hash) return;
  return {
    root: pinned,
    source: lines.slice(0, lineEnd).join('\n'),
    covered,
    digest: hash,
    anchors,
    newIds,
    replacedBytes: replacedBytes + Buffer.byteLength(previous?.summaryText ?? ''),
  };
}
const output = z.strictObject({
  version: z.literal(1),
  items: z
    .array(z.strictObject({ kind: summaryFactKind, ref: z.string(), quote: z.string().trim().min(1).max(600) }))
    .min(1)
    .max(24),
});
export function approveSummary(plan: Frozen, response: string): { candidate?: Candidate; reason?: string } {
  if (Array.from(response).length > MAX_SUMMARY_CHARS) return { reason: 'too_long' };
  let json: unknown;
  try {
    json = JSON.parse(response.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, '$1'));
  } catch {
    return { reason: 'invalid_output' };
  }
  const parsed = output.safeParse(json);
  if (!parsed.success) return { reason: 'invalid_output' };
  const references: SummaryCitation[] = [];
  let fresh = false;
  for (const { kind, ref, quote } of parsed.data.items) {
    const origin = plan.anchors.get(ref);
    if (!origin?.visible.includes(quote) || untrusted.test(quote)) return { reason: 'invalid_reference' };
    if (plan.newIds.has(origin.messageId)) fresh = true;
    const offset = (origin.offset ?? 0) + Array.from(origin.visible.slice(0, origin.visible.indexOf(quote))).length;
    references.push({ kind, quote, messageId: origin.messageId, partId: origin.partId, offset });
  }
  const uptoMessageId = plan.covered.at(-1);
  if (!fresh || !uptoMessageId) return { reason: 'no_change' };
  const summaryText = JSON.stringify({ version: 1, items: references });
  if (Array.from(summaryText).length > MAX_SUMMARY_CHARS) return { reason: 'too_long' };
  if (Buffer.byteLength(summaryText) + 192 >= plan.replacedBytes) return { reason: 'not_smaller' };
  return {
    candidate: {
      version: 1,
      root: plan.root,
      covered: plan.covered,
      references,
      digest: plan.digest,
      summaryText,
      uptoMessageId,
    },
  };
}
