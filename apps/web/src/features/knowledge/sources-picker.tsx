import { KnowledgeSourceKind, type KnowledgeSources } from '@aw/shared';
import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { KNOWLEDGE_COPY as C } from '../../copy/knowledge.ts';
import { useSettings } from '../settings/settings.queries.ts';
import styles from './knowledge.module.css';

const SELECTABLE = [
  KnowledgeSourceKind.Code,
  KnowledgeSourceKind.Docs,
  KnowledgeSourceKind.Design,
  KnowledgeSourceKind.Database,
] as const;
type SelectableSource = (typeof SELECTABLE)[number];

export const hasSource = (s: KnowledgeSources) => SELECTABLE.some((kind) => s[kind]);

function sourceLabel(kind: SelectableSource, designCount: number, databaseCount: number): string {
  if (kind === KnowledgeSourceKind.Design) return C.designCount(designCount);
  if (kind === KnowledgeSourceKind.Database) return C.databaseCount(databaseCount);
  return C.sourceLabel[kind];
}

function summary(sources: KnowledgeSources, designCount: number, databaseCount: number): string {
  const parts = SELECTABLE.filter((kind) => sources[kind]).map((kind) => sourceLabel(kind, designCount, databaseCount));
  return C.sourcesSummary(parts, sources.web);
}

/**
 * What the researcher may draw on (18 §2.1): code, docs, designs and databases, and the separate web switch. Once a
 * conversation started it is shown, locked.
 */
export function SourcesPicker({
  sources,
  databaseCount,
  designCount,
  onChange,
}: {
  sources: KnowledgeSources;
  databaseCount: number;
  designCount: number;
  /** Absent: the conversation's sources, fixed (D67). */
  onChange?: (sources: KnowledgeSources) => void;
}) {
  const [open, setOpen] = useState(false);
  const offline = useSettings()['network.offline'];
  if (onChange === undefined) {
    return (
      <p className={styles.sourcesLine} title={C.projectLocked}>
        <Icon name="lock" size="sm" />
        {summary(sources, designCount, databaseCount)}
      </p>
    );
  }
  return (
    <div className={styles.sources}>
      <button type="button" className={styles.sourcesToggle} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="book" size="sm" />
        {summary(sources, designCount, databaseCount)}
      </button>
      {open && (
        <fieldset className={styles.sourcesBox}>
          <legend className="label">{C.sources}</legend>
          {SELECTABLE.map((kind) => {
            const unavailable = kind === KnowledgeSourceKind.Database && databaseCount === 0;
            return (
              <label key={kind} className="check">
                <input
                  type="checkbox"
                  checked={sources[kind] === true}
                  disabled={unavailable}
                  onChange={(e) => onChange({ ...sources, [kind]: e.target.checked })}
                />
                <span className="col">
                  <span>{sourceLabel(kind, designCount, databaseCount)}</span>
                  {unavailable && <span className="hint">{C.noDatabase}</span>}
                </span>
              </label>
            );
          })}
          <div className={styles.webRow}>
            <div className="col grow">
              <span className="label" id="knowledge-web-label">
                {C.sourceLabel.web}
              </span>
              <span className="hint">{offline ? C.webHintOffline : C.webHint}</span>
            </div>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={sources.web}
              aria-labelledby="knowledge-web-label"
              onClick={() => onChange({ ...sources, web: !sources.web })}
            />
          </div>
          {!hasSource(sources) && <p className="error-text">{C.needSource}</p>}
        </fieldset>
      )}
    </div>
  );
}
