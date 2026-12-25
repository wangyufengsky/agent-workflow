import { estimatedTokens } from './budget.ts';
import { DEFAULT_BYTES_PER_TOKEN } from './limits.ts';
import { hasModelContent, type Messages } from './messages.ts';

export type Compaction = { id: string; boundaryMessageId: string; summaryText: string; createdAt: number };
type Part = Messages[number]['parts'][number];
const keepTokens = (usable: number) => Math.min(15_000, Math.floor(usable * 0.25));
const rules = /(?:^|[/\\])(?:agents\.md|claude\.md|context\.md|copilot-instructions\.md)$/i;

export function referenceText(part: Part, messageId: string, recallTool: string | undefined) {
  return recallTool
    ? `[Old tool result cleared; messageId=${messageId} partId=${part.id}. Call ${recallTool} if needed.]`
    : '[Old tool result cleared]';
}

function protectedTool(p: Extract<Part, { type: 'tool' }>) {
  // recall 只开放无附件的文本结果，不能留下无法使用的回查指针。
  if (p.tool === 'skill' || p.state.status !== 'completed' || p.state.attachments?.length) return true;
  if (p.tool !== 'read') return false;
  const { input, metadata, output } = p.state;
  const { display, loaded } = metadata;
  const path = typeof display === 'object' && display && 'path' in display ? display.path : input.filePath;
  return (
    rules.test(String(path)) || (Array.isArray(loaded) && loaded.length > 0) || output.includes('<system-reminder>')
  );
}

const encoder = new TextEncoder();

function batch(message: Messages[number]) {
  return message.parts.flatMap((part) => {
    if (part.type !== 'tool' || part.state.status !== 'completed' || protectedTool(part)) return [];
    const tokens = Math.ceil(encoder.encode(part.state.output).length / DEFAULT_BYTES_PER_TOKEN);
    return [{ part, tokens }];
  });
}

/** V1 一条消息内可以并行调用多个工具，按整步计算保护区。 */
function pruneCandidates(messages: Messages, usable: number, overflow: boolean) {
  const protect = Math.min(40_000, Math.floor(usable * 0.4));
  const minimum = Math.min(20_000, Math.floor(usable * 0.2));
  const old: Part[] = [];
  const withinTurn = new Set<Part>();
  let users = 0,
    scanned = 0,
    released = 0,
    recent = 0;
  for (const message of messages.toReversed()) {
    if (message.info.role === 'user') {
      users++;
      continue;
    }
    if (message.info.summary) break;
    if (users === 1) continue;
    const outputs = batch(message);
    if (users === 0) {
      // 单轮工具流保留最后一步和预算内较新的完整批次，避免下一次回查又清空刚读到的页。
      const lastStep = recent === 0;
      recent += outputs.reduce((sum, value) => sum + value.tokens, 0);
      if (!lastStep && recent > keepTokens(usable)) for (const { part } of outputs) withinTurn.add(part);
      continue;
    }
    for (const { part, tokens } of outputs.reverse()) {
      scanned += tokens;
      if (scanned <= protect) continue;
      old.push(part);
      released += tokens;
    }
  }
  if (overflow || released >= minimum) for (const part of old) withinTurn.add(part);
  return withinTurn;
}

/** 只替换结果字符串，不动调用、参数或原始历史。 */
export function prune(messages: Messages, usable: number, recallTool?: string, overflow = false): Messages {
  const selected = pruneCandidates(messages, usable, overflow);
  if (!selected.size) return messages;
  return messages.map((m) => ({
    info: m.info,
    parts: m.parts.map((p) => {
      if (!selected.has(p) || p.type !== 'tool' || p.state.status !== 'completed') return p;
      const output = referenceText(p, m.info.id, recallTool);
      return output.length < p.state.output.length ? { ...p, state: { ...p.state, output } } : p;
    }),
  }));
}

function completed({ info, parts }: Messages[number]) {
  return (
    info.role === 'user' ||
    (info.time.completed !== undefined &&
      !info.error &&
      parts.every((p) => p.type !== 'tool' || p.state.status === 'completed' || p.state.status === 'error'))
  );
}

/** 返回最后一条交接消息的下标。V1 的同一步并行调用位于一条完整消息内。 */
export function selectCompactionBoundary(
  messages: Messages,
  usable: number,
  trigger: 'auto' | 'manual',
  recovery = false,
): number {
  const before = (limit: number) => messages.findLastIndex((m, i) => i < limit && completed(m) && hasModelContent(m));
  const last = before(messages.length);
  const latest = messages.findLastIndex((m) => m.info.role === 'user');
  if (last < 0) return -1;
  if (trigger === 'manual') return latest > 0 ? before(latest) : last;
  const projected = prune(messages, usable, undefined, true);
  let start = Math.max(0, latest);
  let retained = estimatedTokens(projected.slice(start));
  if (retained > usable * 0.6 || start === 0) {
    const step = projected[last];
    const previous = before(last);
    // 长追问尚未到达模型。先压缩它之前的历史，只有实际超窗的恢复才可交接当前输入。
    if (!recovery && last === latest && previous >= 0) return previous;
    // 单步已超过保留空间或恢复时只剩一轮，交接完整步骤，不能留下孤立的调用或回执。
    if (previous < 0 || (step && estimatedTokens([step]) > usable * 0.6) || (recovery && start === 0)) return last;
    return previous;
  }
  for (let i = start - 1; i > 0; i--) {
    if (messages[i]?.info.role !== 'user') continue;
    retained += estimatedTokens(projected.slice(i, start));
    if (retained > keepTokens(usable)) break;
    start = i;
  }
  return before(start);
}
