import { closeSync, openSync, readSync, statSync } from 'node:fs';
import {
  AppError,
  type AssistantHistoryPage,
  ErrorCode,
  type TranscriptEntry,
  TranscriptEntryKind,
  transcriptEntrySchema,
} from '@aw/shared';
import { mergeTranscriptParts } from '../attempts/index.ts';

const HISTORY_TURNS = 8;
const READ_BYTES = 64 * 1024;
const LF = 10;

/** 从最后一个换行符前面向前读，跨块时拼齐一整行再解码，游标始终落在记录的首字节。 */
function* reverseLines(fd: number, end: number) {
  let position = end - 1;
  let suffix: Buffer[] = [];
  while (position > 0) {
    const start = Math.max(0, position - READ_BYTES);
    const block = Buffer.allocUnsafe(position - start);
    const read = readSync(fd, block, 0, block.length, start);
    if (read !== block.length) throw new Error('Transcript changed while reading history');
    let right = block.length;
    while (right > 0) {
      const lf = block.lastIndexOf(LF, right - 1);
      if (lf < 0) break;
      const part = block.subarray(lf + 1, right);
      yield { offset: start + lf + 1, line: Buffer.concat([part, ...suffix.reverse()]).toString('utf8') };
      suffix = [];
      right = lf;
    }
    suffix.push(block.subarray(0, right));
    position = start;
  }
  yield { offset: 0, line: Buffer.concat(suffix.reverse()).toString('utf8') };
}

function* newestEntries(file: string, before?: number) {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const end = before ?? size;
  if (end > size) throw new AppError(ErrorCode.ValidationFailed, 'Invalid history cursor');
  if (end === 0) return;
  const fd = openSync(file, 'r');
  try {
    if (before !== undefined) {
      const boundary = Buffer.alloc(1);
      readSync(fd, boundary, 0, 1, end - 1);
      if (boundary[0] !== LF) throw new AppError(ErrorCode.ValidationFailed, 'Invalid history cursor');
    }
    for (const row of reverseLines(fd, end))
      yield { offset: row.offset, entry: transcriptEntrySchema.parse(JSON.parse(row.line)) };
  } finally {
    closeSync(fd);
  }
}

export function readAssistantHistory(file: string, before?: number): AssistantHistoryPage {
  const entries: TranscriptEntry[] = [];
  let turns = 0;
  let offset = 0;
  for (const row of newestEntries(file, before)) {
    entries.push(row.entry);
    offset = row.offset;
    if (row.entry.kind === TranscriptEntryKind.UserMessage && ++turns === HISTORY_TURNS) break;
  }
  const lastSeq = entries[0]?.seq ?? 0;
  return { entries: mergeTranscriptParts(entries.reverse()), lastSeq, before: offset || null };
}

/** 从尾部读到当天起点。在合并流式分片前按日期筛选，跨午夜的回复只取当天部分。 */
export function readDiscussionEntries(
  file: string,
  startMs: number,
  endMs: number,
  effective: (seq: number) => boolean,
) {
  const entries: TranscriptEntry[] = [];
  for (const { entry } of newestEntries(file)) {
    if (entry.ts < startMs) break;
    if (entry.ts > endMs || !effective(entry.seq)) continue;
    if (entry.kind === TranscriptEntryKind.UserMessage || entry.kind === TranscriptEntryKind.Text) entries.push(entry);
  }
  return entries.reverse();
}

// 仅使用原始发言明确指定的唯一待办。不能把其他回合或一组同名事项猜作这次任务的来源。
export function sourceTodo(file: string, seq: number) {
  for (const { entry } of newestEntries(file)) {
    if (entry.seq > seq) continue;
    if (entry.seq !== seq || entry.kind !== TranscriptEntryKind.UserMessage) return;
    const todos = entry.data.workRefs?.filter((ref) => ref.kind === 'todo');
    return todos?.length === 1 ? todos[0]?.id : undefined;
  }
}

/** 业务来源定位可以回溯到旧卡片。卡片本身的位置只能用于定位，不能作为用户选择。 */
export function confirmationSource(file: string, confirmationId: string) {
  for (const { entry } of newestEntries(file))
    if (entry.kind === TranscriptEntryKind.Confirmation && entry.data.confirmationId === confirmationId)
      return entry.sourceSeq ?? entry.seq;
}

/** 只读到最近一次有效发言。业务来源不要求用户手选技能。 */
export function confirmedUserSource(file: string, confirmationId: string, effective: (seq: number) => boolean) {
  let sourceSeq: number | undefined;
  for (const { entry } of newestEntries(file)) {
    if (entry.kind === TranscriptEntryKind.Confirmation && entry.data.confirmationId === confirmationId) {
      if (sourceSeq !== undefined || entry.sourceSeq === undefined || !effective(entry.seq)) return;
      sourceSeq = entry.sourceSeq;
    }
    if (entry.kind === TranscriptEntryKind.UserMessage && effective(entry.seq)) {
      if (entry.seq === sourceSeq) return { seq: entry.seq, refs: entry.data.skills ?? [] };
      return;
    }
  }
}
