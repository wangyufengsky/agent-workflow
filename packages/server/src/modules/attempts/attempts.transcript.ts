import {
  appendFileSync,
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import {
  mergePiece,
  TRANSCRIPT_PAGE_SIZE,
  type TranscriptEntry,
  type TranscriptPage,
  transcriptEntrySchema,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';

/** An entry before the store numbers and timestamps it. */
export type NewTranscriptEntry = TranscriptEntry extends infer E
  ? E extends TranscriptEntry
    ? Omit<E, 'seq' | 'ts'>
    : never
  : never;

// 数据库回滚时只撤销当前写入。按字节校验末尾，不重写历史，也不依赖成果是否仍存在。
function undoAppend(file: string, appended: string) {
  const expected = Buffer.from(appended);
  const fd = openSync(file, 'r+');
  try {
    const start = fstatSync(fd).size - expected.length;
    const tail = Buffer.alloc(expected.length);
    if (start < 0 || readSync(fd, tail, 0, tail.length, start) !== tail.length || !tail.equals(expected)) {
      throw new Error('Transcript tail changed during rollback');
    }
    ftruncateSync(fd, start);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append-only JSONL, one file per subject (10 §3): attempts at `runs/<taskId>/<attemptId>.jsonl`, assistant
 * conversations at `assistant/conversations/<id>.jsonl`. Every appended entry is also handed to `onAppend`, which
 * pushes it over SSE. Appends are synchronous so entries keep the order of the events that produced them.
 */
export function createTranscriptStore<S extends { id: string }>({
  fileOf,
  onAppend,
  clock,
}: {
  fileOf(subject: S): string;
  onAppend(subject: S, entries: TranscriptEntry[]): void;
  clock: Clock;
}) {
  const lastSeq = new Map<string, number>();

  /**
   * The file's lines, unparsed. `append` numbers entries 1, 2, 3… one per line, so line `i` holds seq `i + 1`: a page
   * is a slice of lines and only its own lines are parsed (a long session's file runs to megabytes).
   */
  function lines(file: string): string[] {
    if (!existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    return text === '' ? [] : text.slice(0, -1).split('\n');
  }

  function currentSeq(subject: S) {
    const cached = lastSeq.get(subject.id);
    if (cached !== undefined) return cached;
    const seq = lines(fileOf(subject)).length;
    lastSeq.set(subject.id, seq);
    return seq;
  }

  return {
    nextSeq(subject: S) {
      return currentSeq(subject) + 1;
    },
    append(subject: S, entries: readonly NewTranscriptEntry[], afterRollback?: (undo: () => void) => void): void {
      if (entries.length === 0) return;
      const file = fileOf(subject);
      const previous = currentSeq(subject);
      let seq = previous;
      const ts = clock.now();
      const numbered = entries.map((e) => transcriptEntrySchema.parse({ ...e, seq: ++seq, ts }));
      mkdirSync(dirname(file), { recursive: true });
      const appended = numbered.map((e) => `${JSON.stringify(e)}\n`).join('');
      appendFileSync(file, appended);
      afterRollback?.(() => {
        undoAppend(file, appended);
        lastSeq.set(subject.id, previous);
      });
      lastSeq.set(subject.id, seq);
      onAppend(subject, numbered);
    },

    /**
     * Entries after `afterSeq`, one page at a time. Within a page a streaming part shows once, at the position where it
     * started, with its lines merged into one piece (D104) and the seq and time of its last line; later pages (and SSE)
     * continue the part, which readers merge by `partId`.
     */
    read(subject: S, afterSeq: number, isEnded: boolean, cutoff?: number): TranscriptPage {
      const all = lines(fileOf(subject)).slice(0, cutoff);
      const page = all
        .slice(afterSeq, afterSeq + TRANSCRIPT_PAGE_SIZE)
        .map((line) => transcriptEntrySchema.parse(JSON.parse(line)));
      const hasMore = all.length > afterSeq + page.length;
      return {
        entries: mergeTranscriptParts(page),
        lastSeq: page.at(-1)?.seq ?? afterSeq,
        hasMore,
        done: isEnded && !hasMore,
      };
    },

    /** 同一来源的多段授权合并校验，保留与单页读取相同的文本锚点。 */
    *pages(subject: S) {
      const all = lines(fileOf(subject));
      for (let i = 0; i < all.length; i += TRANSCRIPT_PAGE_SIZE)
        yield mergeTranscriptParts(
          all.slice(i, i + TRANSCRIPT_PAGE_SIZE).map((line) => transcriptEntrySchema.parse(JSON.parse(line))),
        );
    },

    /** 交接读取开始时固定字节边界；并发追加的消息留给源对话。 */
    async *snapshot(subject: S): AsyncGenerator<TranscriptEntry> {
      const file = fileOf(subject);
      const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (bytes === 0) return;
      const input = createReadStream(file, { start: 0, end: bytes - 1, encoding: 'utf8' });
      const reader = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of reader) yield transcriptEntrySchema.parse(JSON.parse(line));
      } finally {
        reader.close();
        input.destroy();
      }
    },

    /** 升级会话时只回放最近的可见文字，避免把完整历史一次装入模型。 */
    tail(subject: S, count: number, include?: (seq: number) => boolean): TranscriptEntry[] {
      const all = lines(fileOf(subject));
      const kept: TranscriptEntry[] = [];
      // 先按序号挑选，再截取最近的有效记录。被撤销的长轮次不占用交接窗口。
      while (kept.length < count) {
        const seq = all.length;
        const line = all.pop();
        if (line === undefined) break;
        if (!include || include(seq)) kept.push(transcriptEntrySchema.parse(JSON.parse(line)));
      }
      return kept.reverse();
    },

    /** The subject is gone (a deleted conversation); its file is removed by the caller. */
    forget(subject: S): void {
      lastSeq.delete(subject.id);
    },

    /** Deletes the subject's file (a deleted research attempt). */
    remove(subject: S): void {
      rmSync(fileOf(subject), { force: true });
      lastSeq.delete(subject.id);
    },
  };
}
export type TranscriptStore<S extends { id: string }> = ReturnType<typeof createTranscriptStore<S>>;

export function mergeTranscriptParts(page: TranscriptEntry[]): TranscriptEntry[] {
  const merged: TranscriptEntry[] = [];
  const indexOfPart = new Map<string, number>();
  for (const entry of page) {
    const partId = 'partId' in entry ? entry.partId : undefined;
    const at = partId === undefined ? undefined : indexOfPart.get(partId);
    if (at !== undefined) {
      const before = merged[at];
      // Only text and reasoning lines have a partId.
      if (before !== undefined && 'partId' in before && 'partId' in entry)
        merged[at] = { ...entry, data: mergePiece(before.data, entry.data) };
      continue;
    }
    if (partId !== undefined) indexOfPart.set(partId, merged.length);
    merged.push(entry);
  }
  return merged;
}
