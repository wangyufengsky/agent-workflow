// 列表编号可单独占一行。句尾才检查孤立编号，避免把小数、版本号和普通数字句号当成下一项。
const listMarker =
  /^(?:[-*+•·]|[（(](?:[\p{Nd}零〇一二三四五六七八九十百]+|[A-Za-z])[）)]|[\p{Nd}零〇一二三四五六七八九十百]+(?:[、)）]|[.．](?!\p{Nd})))/u;
function markerOnly(unit: string) {
  const start = Math.max(unit.lastIndexOf('：'), unit.lastIndexOf(':'), unit.lastIndexOf('\n')) + 1;
  const end = unit.slice(start).trimStart();
  return listMarker.exec(end)?.[0] === end;
}

// 口语里的“别”要保留否定作用，但“分别”“识别”“别名”并非禁止事项。
const imperative =
  /(?:^|[\s，、：:；;,.。！？!?]|请|先|暂时|这次|本次|千万|切记|现在|也|还|都|可)别(?!名|人|的|处|扭)|别[再动]/u;
function awaitsObject(text: string) {
  return (
    /(?:不|不[得能准许应可]|不允许|禁止|严禁|勿|不要|未经|拒绝|仅限|限于|只能|\b(?:no|not|never|without|except|forbidden|cannot|\w+n['’]t))$/iu.test(
      text,
    ) ||
    (text.endsWith('别') && imperative.test(text))
  );
}

// 拆句时不把小数、千位分隔符、冒号或相邻分句当作边界。
export function statements(text: string) {
  const units = text
    .split(/(?<=[。！？!?])|(?<=\.)\s+|(?<![：:、,，；;\r])\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
  // 短作用域标题和紧随的限制一同保留。跨行时按原始下标还原换行和空格。
  const result: string[] = [];
  let offset = 0;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (!unit) continue;
    const start = text.indexOf(unit, offset);
    offset = start + unit.length;
    let next = units[i + 1];
    const heading =
      unit.length <= 96 &&
      /^(?:(?:本次|适用|当前|操作)?(?:对象|范围|环境|作用域|项目)(?:是|为|限于)|关于|对于|针对|(?:生产|测试|正式|灰度)环境[。.]?$|(?:scope|target|environment)\b)/iu.test(
        unit,
      );
    // 行尾的否定词不能与宾语分开。禁止事项下的列表必须保留标题和同级各项。
    let restricted = restriction(unit);
    let previous = unit;
    while (next) {
      const pending = awaitsObject(previous);
      // 一次软换行可以落在禁止事项中的任意位置。未写句末标点时保留同一段，
      // 空行和独立的敏感行仍是边界，不能因过滤敏感行而一起丢掉相邻限制。
      const nextStart = text.indexOf(next, offset);
      const wrapped =
        restricted &&
        !/[。！？!?….]$/u.test(previous) &&
        !/\n\s*\n/u.test(text.slice(offset, nextStart)) &&
        !sensitiveContext.test(previous) &&
        !sensitiveContext.test(next);
      const numbered = markerOnly(previous) || (restricted && /\s\p{Nd}+\.$/u.test(previous));
      if (
        !pending &&
        !wrapped &&
        !numbered &&
        !(restricted && listMarker.test(next)) &&
        !(previous === unit && heading && restriction(next))
      )
        break;
      offset = nextStart + next.length;
      restricted = restricted || restriction(next);
      previous = next;
      i++;
      next = units[i + 1];
    }
    result.push(text.slice(start, offset));
  }
  return result;
}
export function restriction(text: string) {
  if (imperative.test(text)) return true;
  return /不\s*[\p{Script=Han}A-Za-z]|禁[止用]|严禁|尚未|无权|未[获准授确经]|免于|无须|只[能许可做读限在用对向]|仅|限于|最多|至少|上限|下限|撤[销回]|拒绝|无效|停[止用]|必须|[须需]经|须[在由人]|核准|务必|除非|不许|勿|未批准|允许|授权|审批|\b(?:no|never|not|only|must|forbid(?:den)?|cannot|without|(?:don|can|mustn|shouldn|mayn|won|isn|aren|couldn)['’]t|limit(?:ed)?|except|revoked?|denied|allowed?)\b/iu.test(
    text,
  );
}

/** 对引文来源而非摘要文字判定，防止从否定原句中截出肯定子串。 */
export function verifiedExcerpt(source: string, quote: string, kind: string, user: boolean, offset?: number) {
  // 引用偏移按 Unicode 码点保存，JS 的字符串下标使用 UTF-16 代码单元。
  const start = offset === undefined ? source.indexOf(quote) : Array.from(source).slice(0, offset).join('').length;
  if (!quote || start < 0 || !source.startsWith(quote, start)) return false;
  if (user && restriction(quote) && kind !== 'constraint') return false;
  if (source.trim() === quote) return true;
  // 校验实际引用的那个位置，另一处恰有相同的肯定短句不能证明这里也允许。
  const end = start + quote.length;
  let cursor = 0;
  let begun = false;
  for (const unit of statements(source)) {
    const left = source.indexOf(unit, cursor);
    cursor = left + unit.length;
    if (left === start) begun = true;
    if (left > start && !begun) return false;
    if (!begun || cursor < end) continue;
    return cursor === end || (!user && cursor === end + 1 && /[。！!?？.]$/u.test(unit));
  }
  return false;
}
export const sensitiveContext =
  /\b(?:bearer\s+\S+|(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[\dA-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+))|-----BEGIN [^-\n]*PRIVATE KEY|(?:password|passwd|secret|credential|token|api[-_ ]?key|access[-_ ]?key|authorization|cookie|密码|密钥|令牌)["']?\s*[:=]\s*\S+|:\/\/[^\s/]+:[^\s/]+@|[?&](?:sig|signature|auth|key|code)=|(?:^|[/\\])(?:\.env|\.ssh|\.aws|\.npmrc|credentials|id_rsa)(?:\b|$)|<\/?(?:think|analysis|reasoning)>/iu;
