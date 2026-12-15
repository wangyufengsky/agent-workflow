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
    const next = units[i + 1];
    if (
      next &&
      unit.length <= 96 &&
      /^(?:(?:本次|适用|当前|操作)?(?:对象|范围|环境|作用域|项目)(?:是|为|限于)|关于|对于|针对|(?:生产|测试|正式|灰度)环境[。.]?$|(?:scope|target|environment)\b)/iu.test(
        unit,
      ) &&
      restriction(next)
    ) {
      offset = text.indexOf(next, offset) + next.length;
      result.push(text.slice(start, offset));
      i++;
    } else result.push(unit);
  }
  return result;
}
export function restriction(text: string) {
  return /不[\p{Script=Han}]|禁[止用]|严禁|尚未|无权|未[获准授确经]|免于|无须|只[能许可做读限]|仅|限于|最多|至少|上限|下限|撤[销回]|拒绝|无效|停[止用]|必须|[须需]经|须[在由人]|核准|务必|除非|不许|勿|别[再动]|未批准|允许|授权|审批|\b(?:no|never|not|only|must|forbid(?:den)?|cannot|without|(?:don|can|mustn|shouldn|mayn|won|isn|aren|couldn)['’]t|limit(?:ed)?|except|revoked?|denied|allowed?)\b/iu.test(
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
