import { PassThrough } from 'node:stream';

// 只保留内存中的近期回显。断开慢读者不会结束终端或影响其他视图。
export const TERMINAL_SCROLLBACK = 128 * 1024;
export function terminalOutput() {
  let tail = '';
  let ended = false;
  const readers = new Set<PassThrough>();
  return {
    get tail() {
      return tail;
    },
    write(chunk: string) {
      tail = (tail + chunk).slice(-TERMINAL_SCROLLBACK);
      for (const reader of readers)
        if (!reader.write(chunk) && reader.writableLength > TERMINAL_SCROLLBACK) reader.destroy();
    },
    end() {
      ended = true;
      for (const reader of readers) reader.end();
      readers.clear();
    },
    subscribe() {
      const reader = new PassThrough();
      if (tail) reader.write(tail);
      if (ended) reader.end();
      else {
        readers.add(reader);
        reader.once('close', () => readers.delete(reader));
      }
      return reader;
    },
  };
}
