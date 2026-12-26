import { Children, Fragment, isValidElement, type ReactNode, useEffect, useRef, useState } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { COMMON_COPY } from '../copy/common.ts';
import { highlightCode, type ThemedToken } from './diff/highlight.ts';
import { ErrorState } from './error-state.tsx';
import { ExternalLink } from './external-link.tsx';
import { Icon } from './icon.tsx';
import styles from './markdown.module.css';

const FONT_ITALIC = 1;
const FONT_BOLD = 2;
const COPY_RESET_MS = 1500;

function readProp(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  return Reflect.get(value, key);
}

export function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    let out = '';
    for (const item of node) out += textOf(item);
    return out;
  }
  if (isValidElement(node)) return textOf(readProp(node.props, 'children'));
  return '';
}

function extractCodeBlock(children: ReactNode): {
  className: string | undefined;
  language: string | undefined;
  text: string;
} {
  const child = Children.toArray(children).find(isValidElement);
  if (child === undefined || child.type !== 'code') {
    return { className: undefined, language: undefined, text: textOf(children) };
  }
  const rawClass = readProp(child.props, 'className');
  const className = typeof rawClass === 'string' ? rawClass : undefined;
  const match = className === undefined ? null : /(?:^|\s)language-([^\s]+)/.exec(className);
  const language = match?.[1];
  const text = textOf(readProp(child.props, 'children'));
  return { className, language, text };
}

function renderTokens(lines: readonly ThemedToken[][]): ReactNode {
  return lines.map((line, lineIndex) => (
    // Line order is fixed by the tokenized text.
    // biome-ignore lint/suspicious/noArrayIndexKey: line index is the line's identity
    <Fragment key={lineIndex}>
      {line.map((token, tokenIndex) => (
        <span
          // Tokens of a line never reorder.
          // biome-ignore lint/suspicious/noArrayIndexKey: position is the token's identity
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

function CopyButton({ text, onError }: { text: string; onError: (error: unknown) => void }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    onError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = undefined;
      }, COPY_RESET_MS);
    } catch (error) {
      setCopied(false);
      onError(error);
    }
  };

  return (
    <button
      type="button"
      className={styles.copyBtn}
      data-copied={copied ? 'true' : undefined}
      onClick={() => {
        void handleCopy();
      }}
    >
      <Icon name={copied ? 'check' : 'copy'} size="sm" />
      <span>{copied ? COMMON_COPY.copied : COMMON_COPY.copy}</span>
    </button>
  );
}

function CodeBlock({ children }: { children: ReactNode }) {
  const { className, language, text } = extractCodeBlock(children);
  const tokenKey = language === undefined ? undefined : `${language}\0${text}`;
  const [highlighted, setHighlighted] = useState<{ key: string; tokens: ThemedToken[][] } | null>(null);
  const [copyError, setCopyError] = useState<unknown>(null);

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
  const copyText = text.endsWith('\n') ? text.slice(0, -1) : text;

  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHead}>
        <span className={styles.codeLang}>{language ?? COMMON_COPY.code}</span>
        <CopyButton text={copyText} onError={setCopyError} />
      </div>
      {copyError !== null && <ErrorState error={copyError} message={COMMON_COPY.copyFailed} />}
      <pre>
        <code className={className}>{tokens === null ? text : renderTokens(tokens)}</code>
      </pre>
    </div>
  );
}

const links: Components = {
  a: ({ href, children }) => (href === undefined ? children : <ExternalLink href={href}>{children}</ExternalLink>),
};

const blockComponents: Components = {
  ...links,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => (
    <div className={styles.tableWrap}>
      <table>{children}</table>
    </div>
  ),
};

/** One line of text (an assumption, a file's description): emphasis, code and links; anything else keeps its text. */
const INLINE_ELEMENTS = ['p', 'strong', 'em', 'del', 'code', 'a'];
const inlineComponents: Components = { ...links, p: ({ children }) => children };

/**
 * Model-written Markdown (summaries, reports, answers, questions; 14 §2.2). Raw HTML is not rendered, so the text
 * cannot inject markup; links open in the system browser. `components` replaces how elements render (the knowledge
 * answer's citation marks, 18 §2.1); `inline` renders inside a line of other text.
 */
export function Markdown({
  source,
  components,
  inline = false,
  rehypePlugins = [],
}: {
  source: string;
  components?: Components;
  inline?: boolean;
  rehypePlugins?: Options['rehypePlugins'];
}) {
  if (inline) {
    return (
      <span className={styles.inline}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          allowedElements={INLINE_ELEMENTS}
          unwrapDisallowed
          components={{ ...inlineComponents, ...components }}
        >
          {source}
        </ReactMarkdown>
      </span>
    );
  }
  return (
    <div className={styles.markdown}>
      <ReactMarkdown
        rehypePlugins={rehypePlugins}
        remarkPlugins={[remarkGfm]}
        components={{ ...blockComponents, ...components }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
