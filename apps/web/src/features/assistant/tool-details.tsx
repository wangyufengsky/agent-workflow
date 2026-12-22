import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import styles from './cards.module.css';

const OUTPUT_PREVIEW_LINES = 12;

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

function OutputBlock({ text, failed }: { text: string; failed: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split('\n');
  const needsFold = !failed && lines.length > OUTPUT_PREVIEW_LINES;
  const shown = needsFold && !expanded ? lines.slice(0, OUTPUT_PREVIEW_LINES).join('\n') : text;
  const hiddenCount = lines.length - OUTPUT_PREVIEW_LINES;
  return (
    <div className={styles.detailBlock} data-tone={failed ? 'danger' : undefined}>
      <div className={styles.detailHead}>
        <span>{failed ? D.toolErrorOutput : D.toolOutput}</span>
        <CopyButton text={text} />
      </div>
      <pre className={styles.detailPre}>{shown}</pre>
      {needsFold && (
        <button type="button" className={styles.detailMore} onClick={() => setExpanded(!expanded)}>
          {expanded ? D.toolCollapseLines : D.toolExpandLines(hiddenCount)}
        </button>
      )}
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
  return (
    <>
      <div className={styles.detailBlock}>
        <div className={styles.detailHead}>
          <span>{D.toolCommand}</span>
          <CopyButton text={command} />
        </div>
        <pre className={styles.detailPre}>{command}</pre>
      </div>
      {output !== undefined && output !== '' && <OutputBlock text={output} failed={failed} />}
      <RawJsonToggle json={rawJson} />
    </>
  );
}

export function EditDiffDetails({
  before,
  after,
  error,
  rawJson,
}: {
  before: string;
  after: string;
  error: string | undefined;
  rawJson: string;
}) {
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

  return (
    <>
      {error !== undefined && error !== '' && <OutputBlock text={error} failed />}
      {(removed.length > 0 || added.length > 0) && (
        <div className={styles.detailBlock}>
          <div className={styles.detailHead}>
            <span>{D.toolDiff}</span>
            <span className={styles.actionDelta}>
              <span className={styles.deltaAdd}>+{added.length}</span>
              {removed.length > 0 && <span className={styles.deltaDel}>−{removed.length}</span>}
            </span>
          </div>
          <pre className={styles.detailPre}>
            {ctxBefore.length > 0 && (
              <span className={styles.diffCtx}>{`${ctxBefore.map((line) => `  ${line}`).join('\n')}\n`}</span>
            )}
            {removed.length > 0 && (
              <span className={styles.diffDel}>{`${removed.map((line) => `− ${line}`).join('\n')}\n`}</span>
            )}
            {added.length > 0 && (
              <span className={styles.diffAdd}>{`${added.map((line) => `+ ${line}`).join('\n')}\n`}</span>
            )}
            {ctxAfter.length > 0 && (
              <span className={styles.diffCtx}>{ctxAfter.map((line) => `  ${line}`).join('\n')}</span>
            )}
          </pre>
        </div>
      )}
      <RawJsonToggle json={rawJson} />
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
  return (
    <>
      {output !== undefined && output !== '' && (
        <div className={styles.detailBlock} data-tone={failed ? 'danger' : undefined}>
          <div className={styles.detailHead}>
            <span>{failed ? D.toolErrorOutput : D.toolSnippet}</span>
            <CopyButton text={output} />
          </div>
          <pre className={styles.detailPre}>{output.split('\n').slice(0, OUTPUT_PREVIEW_LINES).join('\n')}</pre>
        </div>
      )}
      <RawJsonToggle json={rawJson} />
    </>
  );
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
