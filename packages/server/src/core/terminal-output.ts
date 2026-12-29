import { PassThrough } from 'node:stream';

// 只保留内存中的近期回显。断开慢读者不会结束终端或影响其他视图。
export const TERMINAL_SCROLLBACK = 128 * 1024;
export function terminalOutput() {
  let tail = '';
  let length = 0;
  const feed = outputFeed();
  return {
    get length() {
      return length;
    },
    get tail() {
      return tail;
    },
    write(chunk: string) {
      length += chunk.length;
      tail = (tail + chunk).slice(-TERMINAL_SCROLLBACK);
      if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
      feed.write(chunk);
    },
    end: feed.end,
    subscribe: () => feed.subscribe(tail),
  };
}

/** 快照与后续数据使用同一条流，订阅时没有轮询间隙。 */
export function outputFeed() {
  let ended = false;
  const readers = new Set<PassThrough>();
  return {
    write(chunk: string) {
      for (const reader of readers)
        if (!reader.write(chunk) && reader.writableLength > TERMINAL_SCROLLBACK) reader.destroy();
    },
    end() {
      ended = true;
      for (const reader of readers) reader.end();
      readers.clear();
    },
    subscribe(snapshot: string) {
      const reader = new PassThrough();
      if (snapshot) reader.write(snapshot);
      if (ended) reader.end();
      else {
        readers.add(reader);
        reader.once('close', () => readers.delete(reader));
      }
      return reader;
    },
  };
}
