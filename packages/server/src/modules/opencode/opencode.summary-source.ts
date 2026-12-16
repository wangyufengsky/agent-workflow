import { createHash } from 'node:crypto';
import { type SummaryCitation, type SummaryManifest, summaryFactKind } from '@aw/shared';
import {
  eligible,
  type Messages,
  restriction,
  SUMMARY_LABEL,
  statements,
  userPassages,
  verifiedExcerpt,
} from '@aw/shared/context';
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
  previousKind?: SummaryCitation['kind'];
  role: 'user' | 'assistant';
};
type Frozen = {
  root: string | null;
  source: string;
  menu: Map<string, Source>;
  covered: string[];
  digest: string;
  anchors: Map<string, Source>;
  newIds: Set<string>;
  replacedBytes: number;
};
const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export { sensitiveContext } from '@aw/shared/context';

import { sensitiveContext } from '@aw/shared/context';

const safeTool = new Set(['read', 'grep', 'glob']);

// 只把允许回查的可见文字送到独立角色。整批不合格就保留在原处。输入、元数据和隐藏推理不进源包。
const untrusted = sensitiveContext;
function sources(m: Messages[number], index: number) {
  if (!eligible(m)) return [];
  const out: Source[] = [];
  for (const [j, p] of m.parts.entries()) {
    let visible: string;
    if (p.type === 'text') {
      visible = p.text;
      // 用户混合材料里的话不能变成管理员选取的指令。限制由同一份原文的程序检查点保护。
      if (m.info.role === 'user' && userPassages(visible)[0]?.text !== visible) return [];
    } else if (p.type === 'tool' && p.state.status === 'completed') {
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
// 一旦摘要引用用户限制，就必须同时保留本批中其他消息里的限制和更正。
// 只提炼助手事实的旧版摘要仍由程序直接从原文保护用户条款。
function completeRestrictions(parts: Iterable<Source>, refs: SummaryCitation[]) {
  const locked = refs.filter((r) => r.kind === 'constraint');
  for (const part of parts) {
    if (part.role !== 'user') continue;
    const same = locked.filter((r) => r.messageId === part.messageId && r.partId === part.partId);
    const original = new Set(same.flatMap((r) => statements(r.quote)));
    for (const statement of statements(part.visible))
      if (restriction(statement) && !original.has(statement)) return false;
  }
  return true;
}
export function matchesSource(history: Messages, candidate: SummaryManifest) {
  if (candidate.version !== 1 || history.some((m) => m.info.sessionID !== history[0]?.info.sessionID)) return false;
  const required = new Set([...candidate.covered, ...(candidate.root ? [candidate.root] : [])]);
  if (manifestDigest(history, candidate.covered, candidate.root ? [candidate.root] : []) !== candidate.digest)
    return false;
  if (candidate.references.some((r) => r.kind === 'constraint')) {
    const parts = history.flatMap((m, i) => (m.info.role === 'user' && required.has(m.info.id) ? sources(m, i) : []));
    if (!completeRestrictions(parts, candidate.references)) return false;
  }
  return candidate.references.every((cite) => {
    if (!required.has(cite.messageId) || untrusted.test(cite.quote)) return false;
    const index = history.findIndex((m) => m.info.id === cite.messageId);
    const message = history[index];
    const part = message && sources(message, index).find((p) => p.partId === cite.partId);
    return !!part && verifiedExcerpt(part.visible, cite.quote, cite.kind, part.role === 'user', cite.offset);
  });
}
function protectedTail(history: Messages) {
  const user = history.findLastIndex((m) => m.info.role === 'user');
  const reply = history.findLastIndex((m) => m.info.role === 'assistant' && m.info.time.completed !== undefined);
  return Math.min(user, reply);
}
// 前一版只继承已核验的引用。新来源按物理会话顺序冻结，超大单条保留原文，预算内只在完整回复处切断。
// 新版协议只准模型返回选中的编号。由应用决定句界、锁定限制和原始位置。
// 较长段落以完整语句为单位，重复的无增量内容不反复占用管理员预算。
function choices(anchors: Map<string, Source>, cap: number) {
  const menu = new Map<string, Source>();
  let size = 0;
  for (const part of anchors.values()) {
    const paragraphs = part.visible.split(/(?<=[。！？!?])\s+|[\r\n]+/u);
    const units =
      part.visible.length <= 600
        ? [part.visible]
        : part.role === 'user'
          ? statements(part.visible)
          : paragraphs.flatMap((text) => (text.length > 600 ? statements(text) : [text]));
    let offset = 0,
      ordinal = 0;
    const unique = new Set<string>();
    for (const visible of units) {
      const start = part.visible.indexOf(visible, offset);
      if (start < 0) break;
      offset = start + visible.length;
      if (visible.length > 600 || unique.has(visible)) continue;
      unique.add(visible);
      const ref = ordinal++ === 0 ? part.ref : part.ref + 's' + ordinal;
      const item = {
        ...part,
        ref,
        visible,
        offset: (part.offset ?? 0) + Array.from(part.visible.slice(0, start)).length,
      };
      const cost = Buffer.byteLength(JSON.stringify(item)) + 4;
      if (size + cost > cap) break;
      menu.set(ref, item);
      size += cost;
    }
  }
  return menu;
}
export function selectionSource(plan: Frozen) {
  return [...plan.menu.values()]
    .map(({ ref, role, visible, previousKind }) => JSON.stringify([{ ref, role, visible, previousKind }]))
    .join('\n');
}

export function freezeSource(
  history: Messages,
  budget: number,
  previous?: Candidate,
  users?: ReadonlySet<string>,
): Frozen | undefined {
  // OpenCode 的 user 角色也用于应用代投和协作唤醒。只有真实输入可以成为指令来源。
  const visible = (m: Messages[number]) => m.info.role !== 'user' || !users || users.has(m.info.id);
  const cap = Math.min(limit, budget);
  if (history.some((m) => m.info.sessionID !== history[0]?.info.sessionID)) return;
  if (cap < MIN_SOURCE_BYTES || (previous && !matchesSource(history, previous))) return;
  const priorEnd = previous ? history.findIndex((m) => m.info.id === previous.uptoMessageId) : -1;
  const last = protectedTail(history);
  const first = history.findIndex((m) => m.info.role === 'user' && visible(m));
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
    for (const part of parts) anchors.set(part.ref, previousKind ? { ...part, previousKind } : part);
    return true;
  }
  for (const [ordinal, cite] of (previous?.references ?? []).entries()) {
    const index = history.findIndex((m) => m.info.id === cite.messageId);
    const m = history[index];
    if (!m || !visible(m)) return;
    const part = sources(m, index).find((p) => p.partId === cite.partId);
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
    if (!m || !visible(m) || i === tool || i === first) continue;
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
    menu: choices(anchors, cap),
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
const selection = z.strictObject({ version: z.literal(2), refs: z.array(z.string()).min(1).max(24) });
function selected(plan: Frozen, refs: string[]) {
  // 选择结果是追加证据的建议，之前的限制不参与投票，也不能因模型漏选而丢失。
  const ids = new Set([...plan.anchors.values()].filter((p) => p.previousKind === 'constraint').map((p) => p.ref));
  for (const p of plan.menu.values())
    if (p.role === 'user' && !p.previousKind && restriction(p.visible)) ids.add(p.ref);
  for (const ref of refs) ids.add(ref);
  const items = [];
  for (const ref of ids) {
    const p = plan.menu.get(ref);
    if (!p) return;
    const quote = p.visible;
    const kind =
      p.previousKind ??
      (p.role === 'user' && restriction(quote)
        ? 'constraint'
        : /待核实|未核实|不确定|尚未|未知/u.test(quote)
          ? 'open'
          : p.messageId === plan.root
            ? 'objective'
            : 'fact');
    items.push({ kind, ref, quote });
  }
  return { version: 1, items };
}
export function approveSummary(plan: Frozen, response: string): { candidate?: Candidate; reason?: string } {
  if (Array.from(response).length > MAX_SUMMARY_CHARS) return { reason: 'too_long' };
  let json: unknown;
  try {
    json = JSON.parse(response.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, '$1'));
  } catch {
    return { reason: 'invalid_output' };
  }
  const pick = selection.safeParse(json);
  const picked = pick.success ? selected(plan, pick.data.refs) : undefined;
  if (pick.success && !picked) return { reason: 'invalid_reference' };
  const parsed = output.safeParse(picked ?? json);
  if (!parsed.success) return { reason: 'invalid_output' };
  const references: SummaryCitation[] = [];
  const locked = new Set([...plan.anchors.values()].filter((p) => p.previousKind === 'constraint').map((p) => p.ref));
  let fresh = false;
  for (const { kind, ref, quote } of parsed.data.items) {
    const origin = (picked ? plan.menu : plan.anchors).get(ref);
    if (
      !origin ||
      untrusted.test(quote) ||
      !verifiedExcerpt(origin.visible, quote, kind, origin.role === 'user') ||
      (origin.previousKind && (origin.previousKind !== kind || origin.visible !== quote))
    )
      return { reason: 'invalid_reference' };
    locked.delete(ref);
    if (plan.newIds.has(origin.messageId)) fresh = true;
    const offset = (origin.offset ?? 0) + Array.from(origin.visible.slice(0, origin.visible.indexOf(quote))).length;
    references.push({ kind, quote, messageId: origin.messageId, partId: origin.partId, offset });
  }
  // 兼容旧版摘录时，选同一段里较早的许可却漏掉后文撤销，整份候选都不可信。
  // 新协议由程序添加全部用户限制，旧协议同样不能让摘录覆盖原始语义。
  if (!picked) {
    for (const ref of new Set(parsed.data.items.map((item) => item.ref))) {
      const origin = plan.anchors.get(ref);
      if (origin?.role !== 'user' || origin.previousKind) continue;
      const quotes = parsed.data.items.filter((item) => item.ref === ref && item.kind === 'constraint');
      if (statements(origin.visible).some((s) => restriction(s) && !quotes.some((q) => q.quote.includes(s))))
        return { reason: 'invalid_reference' };
    }
  }
  if (
    locked.size ||
    ((picked || references.some((r) => r.kind === 'constraint')) &&
      !completeRestrictions(plan.anchors.values(), references))
  )
    return { reason: 'invalid_reference' };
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
