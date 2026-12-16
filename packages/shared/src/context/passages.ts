// 原话中另附的资料保留在原消息，历史保护只在正文段内连句。所有偏移仍指向原始 UTF-16 文本。
const materialTitle =
  /(?:日志|报错信息|记录|输出|代码|片段|表格|清单数据|资料|材料|引用|原文|数据|响应体|json|csv|logs?|output|records?|data|payload|snippet|table|quote)(?:如下|如下所示)?\s*[：:]$/iu;
const instruction =
  /^(?:[-*•]\s*|\[?\d+[\]、.．)]\s*)?(?:(?:本次|此次|本轮|接下来|这次|另外|最后|范围|当前|操作范围|在.{1,32}环境)[，：:\s]*)?(?:请|只[允可读在对需能限]|禁止|严禁|别|不[要得可准许能允]|未[经获]|切勿|请勿|务必|限制|必须|更正|撤销|仅|(?:do not|never|must|only)\b)/iu;
const logLine =
  /^(?:(?:\[?\d{4}[-/]\d\d[-/]\d\d[ T])?\d\d:\d\d:\d\d|\[?(?:info|debug|warn(?:ing)?|trace|error|fatal)\b|record\s+\d+[/:\s])/iu;
const columns = (line: string) => /^(?:[^,\t|]*[,\t|]){2}/u.test(line);

export function userPassages(text: string) {
  const ranges: { start: number; text: string }[] = [];
  let from = 0;
  function omit(start: number, end: number) {
    if (start > from) ranges.push({ start: from, text: text.slice(from, start) });
    from = end;
  }
  let fence = '',
    payload = false,
    table = false,
    depth = 0;
  for (const match of text.matchAll(/^([^\r\n]*)(?:\r?\n|$)/gmu)) {
    const line = match[0].trim();
    const start = match.index,
      end = start + match[0].length;
    const marker = /^(?:`{3,}|~{3,})/u.exec(line)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = '';
      omit(start, end);
      continue;
    }
    if (marker && !depth) fence = marker;
    // 带引号的字符串中的括号不影响 JSON 的层级。
    const json = depth > 0 || /^(?:\{\s*(?:"|$|\})|\[\s*(?:[{"\d\]]|$))/u.test(line);
    let materialEnd = end;
    if (json) {
      for (const token of line.matchAll(/"(?:\\.|[^"\\])*"|[[\]{}]/gu)) {
        if (token[0] === '{' || token[0] === '[') depth++;
        if (token[0] === '}' || token[0] === ']') {
          depth = Math.max(0, depth - 1);
          if (!depth) {
            const tail = line.slice(token.index + 1).trimStart();
            if (instruction.test(tail)) materialEnd = start + match[0].indexOf(line) + token.index + 1;
            break;
          }
        }
      }
    }
    table = columns(line) && (table || payload || line.startsWith('|') || line.includes('\t'));
    if (marker || json || table || /^>/u.test(line) || logLine.test(line)) {
      omit(start, materialEnd);
      payload = false;
    } else if (payload && line && !instruction.test(line)) {
      omit(start, end);
    } else {
      payload = materialTitle.test(line);
    }
  }
  if (from < text.length) ranges.push({ start: from, text: text.slice(from) });
  const stack: string[] = [];
  return ranges.flatMap((source) => outsidePrivateBlocks(source, stack));
}

// 标识符出现在普通句子中时只隔离标识符所在的句子。完整的推理块、密钥块一律整体隔离。
// 不根据块内标点拆分。未闭合的块只保留它之前的正文。
function outsidePrivateBlocks(source: { text: string; start: number }, stack: string[]) {
  const { text, start } = source;
  const result: (typeof source)[] = [];
  let cursor = 0;
  function keep(end: number) {
    if (end > cursor) result.push({ start: start + cursor, text: text.slice(cursor, end) });
  }
  for (const tag of text.matchAll(/<(\/?)(think|reasoning|analysis)>|-----(BEGIN|END) ([^-\n]*PRIVATE KEY)-----/giu)) {
    const name = (tag[2] ?? tag[4] ?? '').toLowerCase();
    const end = tag.index + tag[0].length;
    if (tag[1] || tag[3]?.toUpperCase() === 'END') {
      if (stack.at(-1) !== name) continue;
      stack.pop();
      if (!stack.length) cursor = end;
    } else {
      if (!stack.length) {
        if (
          tag[2] &&
          (/^\s*(?:标签|标记|字符串|tag\b|`|[”」])/iu.test(text.slice(end)) ||
            (/[？?。！!]/u.test(text[end] ?? '') &&
              /(?:标签|解释|分析|说明|tag\b)/iu.test(text.slice(Math.max(0, tag.index - 32), tag.index)))) &&
          !text.toLowerCase().includes('</' + name + '>', end)
        )
          continue;
        keep(tag.index);
      }
      stack.push(name);
    }
  }
  if (!stack.length) keep(text.length);
  return result;
}
