import type { FileDiffDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { queryKeys } from '../../api/query-keys.ts';
import { DIFF_COPY as C } from '../../copy/diff.ts';
import { revealInPane, sizeReadingPane } from '../reveal-in-pane.ts';
import styles from './diff.module.css';
import { highlight, type ThemedToken } from './highlight.ts';
import { computeInlineDiffRanges, type InlineRange, splitTextByRanges, splitTokensByRanges } from './inline-diff.ts';
import { type DiffHunk, type DiffLine, parseUnifiedDiff, toSplitRows } from './parse-diff.ts';

export type DiffMode = 'unified' | 'split';

/** A line an AI review found something on (27 §4.5): a dot by its number, coloured by severity. */
export type DiffMark = { line: number; side: 'new' | 'old'; severity: string; title: string; description?: string };
/** A line to scroll to and highlight. */
export type DiffFocus = { line: number; side: 'new' | 'old' };

const atLine = (line: DiffLine, at: { line: number; side: 'new' | 'old' }) =>
  (at.side === 'old' ? line.oldNo : line.newNo) === at.line && (at.side === 'old' || line.kind !== 'del');

type Tokens = { old: Map<number, ThemedToken[]>; new: Map<number, ThemedToken[]> };

/** FNV-1a of the diff text: a short cache key for its highlighting. */
function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Each side of the hunks is highlighted as one text, so a token spanning lines inside a hunk keeps its colour. */
async function tokenize(path: string, hunks: readonly DiffHunk[]): Promise<Tokens | null> {
  const lines = hunks.flatMap((h) => h.lines);
  const oldSide = lines.filter((l) => l.oldNo !== null);
  const newSide = lines.filter((l) => l.newNo !== null);
  const [oldTokens, newTokens] = await Promise.all([
    highlight(path, oldSide.map((l) => l.text).join('\n')),
    highlight(path, newSide.map((l) => l.text).join('\n')),
  ]);
  if (oldTokens === null || newTokens === null) return null;
  const byNumber = (side: DiffLine[], tokens: ThemedToken[][], key: 'oldNo' | 'newNo') =>
    new Map(side.flatMap((line, i) => (line[key] === null ? [] : [[line[key], tokens[i] ?? []] as const])));
  return { old: byNumber(oldSide, oldTokens, 'oldNo'), new: byNumber(newSide, newTokens, 'newNo') };
}

const FONT_ITALIC = 1;
const FONT_BOLD = 2;

function renderTokenSpan(token: ThemedToken, content: string, key: number) {
  return (
    <span
      key={key}
      style={{
        color: token.color,
        fontStyle: (token.fontStyle ?? 0) & FONT_ITALIC ? 'italic' : undefined,
        fontWeight: (token.fontStyle ?? 0) & FONT_BOLD ? 600 : undefined,
      }}
    >
      {content}
    </span>
  );
}

function pairInlineDiffs(lines: readonly DiffLine[]) {
  const splitRows = toSplitRows(lines);
  const replacements = new Set<DiffLine>();
  const inlineRanges = new Map<DiffLine, InlineRange[]>();

  for (const row of splitRows) {
    if (row.left?.kind === 'del' && row.right?.kind === 'add') {
      replacements.add(row.right);
      const { oldRanges, newRanges } = computeInlineDiffRanges(row.left.text, row.right.text);
      if (oldRanges.length > 0) inlineRanges.set(row.left, oldRanges);
      if (newRanges.length > 0) inlineRanges.set(row.right, newRanges);
    }
  }

  return { splitRows, replacements, inlineRanges };
}

function Code({
  line,
  tokens,
  inlineRanges,
}: {
  line: DiffLine;
  tokens: Tokens | null | undefined;
  inlineRanges?: readonly InlineRange[] | undefined;
}) {
  const lineTokens =
    line.newNo !== null && line.kind !== 'del' ? tokens?.new.get(line.newNo) : tokens?.old.get(line.oldNo ?? -1);
  const inlineClass = line.kind === 'add' ? styles.inlineAdd : line.kind === 'del' ? styles.inlineDel : undefined;
  const hasInlineRanges = inlineClass !== undefined && inlineRanges !== undefined && inlineRanges.length > 0;

  if (lineTokens === undefined) {
    if (!hasInlineRanges) return <>{line.text}</>;
    return (
      <>
        {splitTextByRanges(line.text, inlineRanges).map((seg, i) =>
          seg.changed ? (
            // Segments of a line never reorder.
            // biome-ignore lint/suspicious/noArrayIndexKey: position is the segment's identity
            <mark key={i} className={inlineClass}>
              {seg.text}
            </mark>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: position is the segment's identity
            <Fragment key={i}>{seg.text}</Fragment>
          ),
        )}
      </>
    );
  }

  if (!hasInlineRanges) {
    return (
      <>
        {lineTokens.map((token, i) =>
          // Tokens of a line never reorder.
          renderTokenSpan(token, token.content, i),
        )}
      </>
    );
  }

  const segments = splitTokensByRanges(lineTokens, inlineRanges);
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i];
    if (seg === undefined) break;
    if (!seg.changed) {
      nodes.push(renderTokenSpan(seg.token, seg.content, i));
      i++;
      continue;
    }
    // Group adjacent changed slices inside a single <mark> so cross-token words render as one pill.
    const markKey = i;
    const markChildren: ReactNode[] = [];
    while (i < segments.length) {
      const current = segments[i];
      if (current === undefined || !current.changed) break;
      markChildren.push(renderTokenSpan(current.token, current.content, i));
      i++;
    }
    nodes.push(
      <mark key={`m-${markKey}`} className={inlineClass}>
        {markChildren}
      </mark>,
    );
  }
  return <>{nodes}</>;
}

const SIGN = { context: ' ', add: '+', del: '−' } as const;

function UnifiedRows({
  hunk,
  tokens,
  annotate,
  marks,
  focus,
}: {
  hunk: DiffHunk;
  tokens: Tokens | null | undefined;
  annotate: boolean;
  marks: readonly DiffMark[];
  focus: DiffFocus | undefined;
}) {
  const { replacements, inlineRanges } = useMemo(() => pairInlineDiffs(hunk.lines), [hunk.lines]);
  return hunk.lines.map((line) => {
    const matching = marks.filter((m) => atLine(line, m));
    const mark = matching[0];
    return (
      <tr
        key={`${line.oldNo}-${line.newNo}`}
        className={styles.line}
        data-kind={line.kind}
        data-mark={mark?.severity}
        data-focus={focus !== undefined && atLine(line, focus) ? true : undefined}
      >
        <td className={styles.no}>{line.oldNo}</td>
        <td className={styles.no} title={mark?.title}>
          {line.newNo}
        </td>
        <td className={styles.sign}>{SIGN[line.kind]}</td>
        <td className={styles.code}>
          <Code line={line} tokens={tokens} inlineRanges={inlineRanges.get(line)} />
          {matching
            .filter((m) => m.description)
            .map((m) => (
              <div key={m.title} className={styles.reviewNote}>
                <strong>{m.title}</strong>　{m.description}
              </div>
            ))}
          {annotate && line.kind !== 'context' && (
            <small className={styles.editLabel}>
              {C.status[line.kind === 'del' ? 'deleted' : replacements.has(line) ? 'modified' : 'added']}
            </small>
          )}
        </td>
      </tr>
    );
  });
}

function SplitRows({
  hunk,
  tokens,
  focus,
}: {
  hunk: DiffHunk;
  tokens: Tokens | null | undefined;
  focus?: DiffFocus | undefined;
}) {
  const { splitRows, inlineRanges } = useMemo(() => pairInlineDiffs(hunk.lines), [hunk.lines]);
  return splitRows.map(({ left, right }) => (
    <tr
      key={`${left?.oldNo}-${right?.newNo}`}
      className={styles.line}
      data-focus={focus && (focus.side === 'old' ? left?.oldNo : right?.newNo) === focus.line ? true : undefined}
    >
      <td className={styles.no}>{left?.oldNo}</td>
      <td className={styles.code} data-kind={left === null ? 'none' : left.kind}>
        {left !== null && <Code line={left} tokens={tokens} inlineRanges={inlineRanges.get(left)} />}
      </td>
      <td className={styles.no}>{right?.newNo}</td>
      <td className={styles.code} data-kind={right === null ? 'none' : right.kind}>
        {right !== null && <Code line={right} tokens={tokens} inlineRanges={inlineRanges.get(right)} />}
      </td>
    </tr>
  ));
}

/** One file's diff, unified or side by side, highlighted once the grammar is loaded (plain text until then). */
export function DiffView({
  file,
  mode,
  annotate = false,
  marks = [],
  focus,
}: {
  file: FileDiffDTO;
  mode: DiffMode;
  annotate?: boolean;
  marks?: readonly DiffMark[] | undefined;
  focus?: DiffFocus | undefined;
}) {
  const parsed = useMemo(() => ('diff' in file ? parseUnifiedDiff(file.diff) : undefined), [file]);
  const scroller = useRef<HTMLDivElement>(null);
  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      scroller.current = element;
      if (annotate) return sizeReadingPane(element);
    },
    [annotate],
  );
  // Scrolling is a side effect on the rendered rows, so it runs after they are in the document.
  useEffect(() => {
    if (focus === undefined) return;
    const pane = scroller.current;
    const row = pane?.querySelector(`table[data-mode="${mode}"] [data-focus]`);
    if (pane && row) revealInPane(pane, row);
  }, [focus, mode]);
  const tokens = useQuery({
    queryKey: queryKeys.syntax(file.path, 'diff' in file ? digest(file.diff) : ''),
    queryFn: () => tokenize(file.path, parsed?.hunks ?? []),
    enabled: parsed !== undefined && parsed.hunks.length > 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  if (!('diff' in file)) return <p className="hint">{C.tooLarge(Math.ceil(file.size / 1024))}</p>;
  if (parsed === undefined || parsed.binary) return <p className="hint">{C.binary}</p>;
  if (parsed.hunks.length === 0) return <p className="hint">{C.empty}</p>;
  return (
    <div className={styles.scroll} ref={attach} data-testid="diff-view">
      <table className={styles.table} data-mode={mode}>
        {/* Fixed layout takes column widths from the first row, which is a hunk header spanning all of them. */}
        <colgroup>
          {mode === 'unified' ? (
            <>
              <col className={styles.noCol} />
              <col className={styles.noCol} />
              <col className={styles.signCol} />
              <col />
            </>
          ) : (
            <>
              <col className={styles.noCol} />
              <col />
              <col className={styles.noCol} />
              <col />
            </>
          )}
        </colgroup>
        <tbody>
          {parsed.hunks.map((hunk) => (
            <Fragment key={hunk.header}>
              <tr className={styles.hunk}>
                <td colSpan={4}>{hunk.header}</td>
              </tr>
              {mode === 'unified' ? (
                <UnifiedRows annotate={annotate} hunk={hunk} tokens={tokens.data} marks={marks} focus={focus} />
              ) : (
                <SplitRows hunk={hunk} tokens={tokens.data} focus={focus} />
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
