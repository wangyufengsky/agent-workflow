import { useEffect, useState } from 'react';
import { highlight, type ThemedToken } from '../../components/diff/highlight.ts';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import styles from './cards.module.css';

const OUTPUT_PREVIEW_LINES = 12;
const FONT_ITALIC = 1;
const FONT_BOLD = 2;

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={styles.blockBtn}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? D.toolCopied : D.toolCopy}
    </button>
  );
}

function JsonToggleButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={styles.blockBtn}
      data-active={open || undefined}
      aria-expanded={open}
      title={D.toolRawJson}
      onClick={onToggle}
    >
      {D.toolJson}
    </button>
  );
}

function JsonDrawer({ json }: { json: string }) {
  return (
    <div className={styles.jsonDrawer}>
      <pre className={styles.json}>{json}</pre>
    </div>
  );
}

function RawJsonToggle({ json }: { json: string }) {
  return (
    <details className={styles.rawToggle}>
      <summary>
        <span className={styles.actionChevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
        {D.toolRawJson}
      </summary>
      <pre className={styles.json}>{json}</pre>
    </details>
  );
}

function OutputBlock({
  text,
  failed,
  label,
  rawJson,
}: {
  text: string;
  failed: boolean;
  label?: string | undefined;
  rawJson?: string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const lines = text.split('\n');
  const needsFold = !failed && lines.length > OUTPUT_PREVIEW_LINES;
  const shown = needsFold && !expanded ? lines.slice(0, OUTPUT_PREVIEW_LINES).join('\n') : text;
  const hiddenCount = lines.length - OUTPUT_PREVIEW_LINES;
  return (
    <div className={styles.detailBlock} data-tone={failed ? 'danger' : undefined}>
      <div className={styles.detailHead}>
        <span>{label ?? (failed ? D.toolErrorOutput : D.toolOutput)}</span>
        <span className={styles.detailActions}>
          <CopyButton text={text} />
          {rawJson !== undefined && <JsonToggleButton open={showJson} onToggle={() => setShowJson((v) => !v)} />}
        </span>
      </div>
      <pre className={styles.detailPre}>{shown}</pre>
      {needsFold && (
        <button type="button" className={styles.detailMore} onClick={() => setExpanded(!expanded)}>
          {expanded ? D.toolCollapseLines : D.toolExpandLines(hiddenCount)}
        </button>
      )}
      {rawJson !== undefined && showJson && <JsonDrawer json={rawJson} />}
    </div>
  );
}

export function BashDetails({
  command,
  output,
  failed,
  rawJson,
}: {
  command: string;
  output: string | undefined;
  failed: boolean;
  rawJson: string;
}) {
  const [showJson, setShowJson] = useState(false);
  return (
    <>
      <div className={styles.detailBlock}>
        <div className={styles.detailHead}>
          <span>{D.toolCommand}</span>
          <span className={styles.detailActions}>
            <CopyButton text={command} />
            <JsonToggleButton open={showJson} onToggle={() => setShowJson((v) => !v)} />
          </span>
        </div>
        <pre className={styles.detailPre}>{command}</pre>
        {showJson && <JsonDrawer json={rawJson} />}
      </div>
      {output !== undefined && output !== '' && <OutputBlock text={output} failed={failed} />}
    </>
  );
}

function HighlightedLine({ text, tokens }: { text: string; tokens: readonly ThemedToken[] | undefined }) {
  if (tokens === undefined) return <>{text}</>;
  return (
    <>
      {tokens.map((token, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: position is the token's identity
          key={i}
          style={{
            color: token.color,
            fontStyle: (token.fontStyle ?? 0) & FONT_ITALIC ? 'italic' : undefined,
            fontWeight: (token.fontStyle ?? 0) & FONT_BOLD ? 600 : undefined,
          }}
        >
          {token.content}
        </span>
      ))}
    </>
  );
}

type DiffRowItem = {
  key: string;
  kind: 'context' | 'del' | 'add';
  lineNo: number;
  text: string;
  tokens: readonly ThemedToken[] | undefined;
};

const DIFF_SIGN = { context: ' ', del: '−', add: '+' } as const;

export function EditDiffDetails({
  before,
  after,
  error,
  rawJson,
  filePath,
}: {
  before: string;
  after: string;
  error: string | undefined;
  rawJson: string;
  filePath?: string | undefined;
}) {
  const [showJson, setShowJson] = useState(false);
  const [highlighted, setHighlighted] = useState<{
    key: string;
    old: ThemedToken[][] | null;
    new: ThemedToken[][] | null;
  } | null>(null);
  const oldLines = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const newLines = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let end = 0;
  while (
    end < oldLines.length - start &&
    end < newLines.length - start &&
    oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]
  ) {
    end += 1;
  }
  const removed = oldLines.slice(start, oldLines.length - end);
  const added = newLines.slice(start, newLines.length - end);
  const ctxBefore = start > 0 ? oldLines.slice(Math.max(0, start - 1), start) : [];
  const ctxAfter = end > 0 ? oldLines.slice(oldLines.length - end, oldLines.length - end + 1) : [];
  const hasDiff = removed.length > 0 || added.length > 0;
  const hasError = error !== undefined && error !== '';
  const oldSideText = [...ctxBefore, ...removed, ...ctxAfter].join('\n');
  const newSideText = [...ctxBefore, ...added, ...ctxAfter].join('\n');
  const tokenKey = filePath !== undefined && hasDiff ? `${filePath}\0${oldSideText}\0${newSideText}` : undefined;

  useEffect(() => {
    if (filePath === undefined || tokenKey === undefined) return;
    let cancelled = false;
    async function load(path: string, key: string) {
      const [oldRes, newRes] = await Promise.all([highlight(path, oldSideText), highlight(path, newSideText)]);
      if (!cancelled && (oldRes !== null || newRes !== null)) {
        setHighlighted({ key, old: oldRes, new: newRes });
      }
    }
    void load(filePath, tokenKey);
    return () => {
      cancelled = true;
    };
  }, [filePath, tokenKey, oldSideText, newSideText]);

  const tokens = tokenKey !== undefined && highlighted?.key === tokenKey ? highlighted : null;

  const rows: DiffRowItem[] = [];
  const ctxBeforeStart = Math.max(0, start - 1);
  for (let i = 0; i < ctxBefore.length; i += 1) {
    const text = ctxBefore[i] ?? '';
    rows.push({
      key: `ctx-b-${i}`,
      kind: 'context',
      lineNo: ctxBeforeStart + i + 1,
      text,
      tokens: tokens?.new?.[i] ?? tokens?.old?.[i],
    });
  }
  for (let i = 0; i < removed.length; i += 1) {
    const text = removed[i] ?? '';
    rows.push({
      key: `del-${i}`,
      kind: 'del',
      lineNo: start + i + 1,
      text,
      tokens: tokens?.old?.[ctxBefore.length + i],
    });
  }
  for (let i = 0; i < added.length; i += 1) {
    const text = added[i] ?? '';
    rows.push({
      key: `add-${i}`,
      kind: 'add',
      lineNo: start + i + 1,
      text,
      tokens: tokens?.new?.[ctxBefore.length + i],
    });
  }
  const ctxAfterStart = newLines.length - end;
  for (let i = 0; i < ctxAfter.length; i += 1) {
    const text = ctxAfter[i] ?? '';
    rows.push({
      key: `ctx-a-${i}`,
      kind: 'context',
      lineNo: ctxAfterStart + i + 1,
      text,
      tokens:
        tokens?.new?.[ctxBefore.length + added.length + i] ?? tokens?.old?.[ctxBefore.length + removed.length + i],
    });
  }

  return (
    <>
      {hasError && <OutputBlock text={error} failed rawJson={hasDiff ? undefined : rawJson} />}
      {hasDiff && (
        <div className={styles.detailBlock}>
          <div className={styles.detailHead}>
            <span>{D.toolDiff}</span>
            <span className={styles.detailActions}>
              <span className={styles.actionDelta}>
                <span className={styles.deltaAdd}>+{added.length}</span>
                {removed.length > 0 && <span className={styles.deltaDel}>−{removed.length}</span>}
              </span>
              <JsonToggleButton open={showJson} onToggle={() => setShowJson((v) => !v)} />
            </span>
          </div>
          <div className={styles.diffWrap}>
            <table className={styles.diffTable}>
              <colgroup>
                <col className={styles.diffNoCol} />
                <col className={styles.diffSignCol} />
                <col />
              </colgroup>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key} className={styles.diffRow} data-kind={row.kind}>
                    <td className={styles.diffNo}>{row.lineNo}</td>
                    <td className={styles.diffSign}>{DIFF_SIGN[row.kind]}</td>
                    <td className={styles.diffCode}>
                      <HighlightedLine text={row.text} tokens={row.tokens} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {showJson && <JsonDrawer json={rawJson} />}
        </div>
      )}
      {!hasDiff && !hasError && <RawJsonToggle json={rawJson} />}
    </>
  );
}

export function ReadDetails({
  output,
  failed,
  rawJson,
}: {
  output: string | undefined;
  failed: boolean;
  rawJson: string;
}) {
  if (output !== undefined && output !== '') {
    return (
      <OutputBlock text={output} failed={failed} label={failed ? D.toolErrorOutput : D.toolSnippet} rawJson={rawJson} />
    );
  }
  return <RawJsonToggle json={rawJson} />;
}

export function GenericDetails({
  output,
  failed,
  rawJson,
}: {
  output: string | undefined;
  failed: boolean;
  rawJson: string;
}) {
  return (
    <>
      <div className={styles.detailBlock}>
        <div className={styles.detailHead}>
          <span>{D.toolParams}</span>
        </div>
        <pre className={styles.detailPre}>{rawJson}</pre>
      </div>
      {output !== undefined && output !== '' && <OutputBlock text={output} failed={failed} />}
    </>
  );
}
