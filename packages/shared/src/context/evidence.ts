// 先在完整正文定位凭据。字段名和值可跨行，不能先切句再匹配。
const credential =
  /\b(?:bearer\s+[^\s。；]+|sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[\dA-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:password|passwd|secret|credential|token|api[-_ ]?key|access[-_ ]?key|authorization|cookie|密码|密钥|令牌)["']?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s。；]+)|:\/\/[^\s/]+:[^\s/]+@|[?&](?:sig|signature|auth|key|code)=[^\s&。；]*|(?:^|[/\\])(?:\.env|\.ssh|\.aws|\.npmrc|credentials|id_rsa)(?:\b|$)[^\s。；]*/iu;
const marker = /<(\/?)(think|reasoning|analysis)>|-----(BEGIN|END) ([^-\n]*PRIVATE KEY)(?:-----)?/iu;
export const sensitiveContext = new RegExp(credential.source + '|' + marker.source, 'iu');
const fields = new RegExp(credential.source, 'giu');
const blocks = new RegExp(marker.source + '|^\\x60{3}', 'gimu');

export function publicText(text: string, authored: boolean) {
  if (!sensitiveContext.test(text)) return [{ text, offset: 0 }];
  const ranges = Array.from(text.matchAll(fields), (m) => ({ start: m.index, end: m.index + m[0].length }));
  const stack: string[] = [];
  let fenced = false,
    start = 0;
  for (const token of text.matchAll(blocks)) {
    const end = token.index + token[0].length;
    if (token[0].startsWith('\x60')) {
      fenced = !fenced;
      if (!fenced && stack.length) {
        ranges.push({ start, end });
        stack.length = 0;
      }
      continue;
    }
    const name = (token[2] ?? token[4] ?? '').toLowerCase();
    if (token[1] || token[3]?.toUpperCase() === 'END') {
      // 孤立的结束标记不代表前面的用户原话是私密块。
      if (!stack.length) ranges.push({ start: token.index, end });
      else if (stack.at(-1) === name) {
        stack.pop();
        if (!stack.length) ranges.push({ start, end });
      }
    } else {
      if (!stack.length) start = token.index;
      stack.push(name);
    }
  }
  if (stack.length) {
    // 用户在一行中提到的孤立标签不属于推理部件。
    const end = authored && !text.includes('\n') && text[start] === '<' ? text.indexOf('>', start) + 1 : text.length;
    ranges.push({ start, end });
  }
  const out: { text: string; offset: number }[] = [];
  let offset = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start > offset) out.push({ text: text.slice(offset, range.start), offset });
    offset = Math.max(offset, range.end);
  }
  if (offset < text.length) out.push({ text: text.slice(offset), offset });
  return out;
}
