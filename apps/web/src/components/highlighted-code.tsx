import { Fragment, memo, type ReactNode, useEffect, useState } from 'react';
import { highlightCode, type ThemedToken } from './diff/highlight.ts';

const FONT_ITALIC = 1;
const FONT_BOLD = 2;
function renderTokens(lines: readonly ThemedToken[][]): ReactNode {
  return lines.map((line, lineIndex) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: 分词结果的行序由原文固定。
    <Fragment key={lineIndex}>
      {line.map((token, tokenIndex) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: 同一行的词元位置固定。
          key={tokenIndex}
          style={{
            color: token.color,
            fontStyle: (token.fontStyle ?? 0) & FONT_ITALIC ? 'italic' : undefined,
            fontWeight: (token.fontStyle ?? 0) & FONT_BOLD ? 600 : undefined,
          }}
        >
          {token.content}
        </span>
      ))}
      {lineIndex < lines.length - 1 ? '\n' : null}
    </Fragment>
  ));
}

export const HighlightedCode = memo(function HighlightedCode({
  language,
  text,
  className,
}: {
  language: string | undefined;
  text: string;
  className?: string | undefined;
}) {
  const tokenKey = language === undefined ? undefined : `${language}\0${text}`;
  const [highlighted, setHighlighted] = useState<{ key: string; tokens: ThemedToken[][] } | null>(null);

  useEffect(() => {
    if (language === undefined || tokenKey === undefined) return;
    let cancelled = false;
    const load = async () => {
      const result = await highlightCode(language, text);
      if (!cancelled && result !== null) setHighlighted({ key: tokenKey, tokens: result });
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [language, text, tokenKey]);

  const tokens = tokenKey !== undefined && highlighted?.key === tokenKey ? highlighted.tokens : null;
  return <code className={className}>{tokens === null ? text : renderTokens(tokens)}</code>;
});
