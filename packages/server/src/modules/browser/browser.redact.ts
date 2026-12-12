/** 标题也可能是省略协议的地址或上一页地址。分别处理查询、OAuth 片段及 #/路由?查询。 */
export function withoutCredentials(text: string) {
  return text
    .replace(/(https?:\/\/)[^/?#\s@]*@/gi, '$1')
    .replace(/([?#])([^?#\s]+)/g, (match: string, prefix: string, query: string) => {
      if (!query.includes('=')) return match;
      const params = new URLSearchParams(query);
      const keys = [...params.keys()];
      // 单独的 state 常用于筛选，只有与授权码或令牌一起出现才属于登录回跳。
      const oauth = keys.some((key) => /^(?:code|access_token|id_token)$/i.test(key));
      for (const key of keys) {
        if (
          /(?:token|password|secret|api[_-]?key|signature|^(?:cookie|authorization|sessionid|code|sig)$)/i.test(key) ||
          (oauth && /^state$/i.test(key))
        )
          params.delete(key);
      }
      if (params.size === keys.length) return match;
      return params.size === 0 ? '' : prefix + params.toString();
    });
}

/** 不把表单、请求头、证书交给助手。页面正文、日志和可选片段也可能回显这些字段。 */
const sensitiveKey =
  /(?:password|passwd|pwd|密码|验证码|token|secret|authorization|cookie|session[_-]?id|api[_-]?key|client[_-]?cert|private[_-]?key|signature)/i;
function redactText(text: string) {
  return withoutCredentials(text)
    .replace(/-----BEGIN [^-]*(?:CERTIFICATE|PRIVATE KEY)-----[\s\S]*?(?:-----END [^-]*-----|$)/gi, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',]+/gi, '[redacted]')
    .replace(/((?:set-cookie|cookie|authorization|client[-_]?cert)\s*[:：=]\s*)[^\n\r]*/gi, '$1[redacted]')
    .replace(
      /(?<![\w.\-密码验证码])(["']?[\w.\-密码验证码]+["']?\s*[:：=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/g,
      (all: string, key: string) => (sensitiveKey.test(key) ? `${key}[redacted]` : all),
    )
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]');
}

/** JSON 按字段处理，避免外层对象吞掉内层的敏感字段。非结构化日志继续按行去除凭据。 */
export function redact(text: string): string {
  if (/^\s*[{[]/.test(text)) {
    try {
      const value: unknown = JSON.parse(text);
      return JSON.stringify(value, (key, part: unknown) => {
        if (sensitiveKey.test(key)) return '[redacted]';
        return typeof part === 'string' ? redactText(part) : part;
      });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // 文本也可能以 [日志级别] 开头。
    }
  }
  return redactText(text);
}
