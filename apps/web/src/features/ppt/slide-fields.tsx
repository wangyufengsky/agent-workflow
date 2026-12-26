import { SlideLayout } from '@aw/shared';
import { useId } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { MATERIALS_COPY as M } from '../../copy/collaboration-materials.ts';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import styles from './ppt.module.css';
import { SlideChanges } from './slide-changes.tsx';
import { type SlideEditorProps, useSlideEditor } from './slide-draft.ts';

const F = C.field;
const CELL_SEPARATOR = '|';

// 输入过程中保留空行、空格和分隔符，只有提交时才忽略空行、按原 schema 整理文字。
const lines = (text: string) => text.split('\n');
const cells = (line: string) => line.split(CELL_SEPARATOR);
const optional = (text: string) => (text.trim() === '' ? undefined : text);

function Text({
  label,
  value,
  rows,
  onChange,
}: {
  label: string;
  value: string;
  rows?: number;
  onChange(text: string): void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {rows === undefined ? (
        <input id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <textarea id={id} className="textarea" rows={rows} value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

export function SlideFields(props: SlideEditorProps & { disabled: boolean; compact?: boolean }) {
  const { disabled, compact } = props;
  const { saved, changed, incompatible, draft, script, current, setDraft, commit, discard, invalid } =
    useSlideEditor(props);
  if (saved && incompatible)
    return (
      <div className="col">
        <SlideChanges edited={saved.fields} latest={undefined} />
        <Button size="sm" disabled={!!saved.saving} onClick={discard}>
          {C.discardEdits}
        </Button>
      </div>
    );
  const titleField = draft.layout !== SlideLayout.Quote && (
    <Text label={F.title} value={draft.title} onChange={(title) => setDraft({ title })} />
  );

  return (
    <>
      <fieldset
        className={styles.fields}
        disabled={disabled}
        onBlur={(e) => {
          if (!disabled && !compact && !changed && !saved?.error && !e.currentTarget.contains(e.relatedTarget))
            commit();
        }}
        aria-label={C.content}
      >
        {titleField}
        {(draft.layout === SlideLayout.Cover ||
          draft.layout === SlideLayout.Section ||
          draft.layout === SlideLayout.Ending) && (
          <Text
            label={compact ? M.summary : F.subtitle}
            value={draft.subtitle ?? ''}
            onChange={(v) => setDraft({ subtitle: optional(v) ?? null })}
          />
        )}
        {draft.layout === SlideLayout.Bullets && (
          <Text
            label={compact ? M.bullets : F.bullets}
            rows={6}
            value={draft.bullets.join('\n')}
            onChange={(v) => setDraft({ bullets: lines(v) })}
          />
        )}
        {draft.layout === SlideLayout.TwoColumn &&
          (['left', 'right'] as const).map((side) => (
            <div key={side} className="col">
              <span className="sub-label">{side === 'left' ? F.left : F.right}</span>
              <Text
                label={F.heading}
                value={draft[side].heading}
                onChange={(heading) => setDraft({ [side]: { ...saved?.fields[side], heading } })}
              />
              <Text
                label={F.bullets}
                rows={4}
                value={draft[side].bullets.join('\n')}
                onChange={(v) => setDraft({ [side]: { ...saved?.fields[side], bullets: lines(v) } })}
              />
            </div>
          ))}
        {draft.layout === SlideLayout.Cards &&
          draft.cards.map((card, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 卡片按版式中的位置编辑
            <div key={i} className="col">
              <Text
                label={`${F.heading} ${i + 1}`}
                value={card.heading}
                onChange={(heading) =>
                  setDraft({ cards: draft.cards.map((c, j) => (j === i ? { ...c, heading } : c)) })
                }
              />
              <Text
                label={`${F.body} ${i + 1}`}
                rows={2}
                value={card.body}
                onChange={(body) => setDraft({ cards: draft.cards.map((c, j) => (j === i ? { ...c, body } : c)) })}
              />
            </div>
          ))}
        {draft.layout === SlideLayout.Steps &&
          draft.steps.map((step, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 步骤按版式中的位置编辑
            <div key={i} className="col">
              <Text
                label={`${F.label} ${i + 1}`}
                value={step.label}
                onChange={(label) => setDraft({ steps: draft.steps.map((s, j) => (j === i ? { ...s, label } : s)) })}
              />
              <Text
                label={`${F.detail} ${i + 1}`}
                value={step.detail ?? ''}
                onChange={(v) =>
                  setDraft({
                    steps: draft.steps.map((s, j) => (j === i ? { ...s, detail: optional(v) } : s)),
                  })
                }
              />
            </div>
          ))}
        {draft.layout === SlideLayout.Stats &&
          draft.stats.map((stat, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 数据按版式中的位置编辑
            <div key={i} className="grid-2">
              <Text
                label={`${F.value} ${i + 1}`}
                value={stat.value}
                onChange={(value) => setDraft({ stats: draft.stats.map((s, j) => (j === i ? { ...s, value } : s)) })}
              />
              <Text
                label={`${F.statLabel} ${i + 1}`}
                value={stat.label}
                onChange={(label) => setDraft({ stats: draft.stats.map((s, j) => (j === i ? { ...s, label } : s)) })}
              />
            </div>
          ))}
        {draft.layout === SlideLayout.Table && (
          <>
            <Text
              label={F.columns}
              value={draft.columns.join(CELL_SEPARATOR)}
              onChange={(v) => setDraft({ columns: cells(v), rows: draft.rows })}
            />
            <Text
              label={F.rows}
              rows={6}
              value={draft.rows.map((row) => row.join(CELL_SEPARATOR)).join('\n')}
              onChange={(v) => setDraft({ columns: draft.columns, rows: lines(v).map(cells) })}
            />
          </>
        )}
        {draft.layout === SlideLayout.Code && (
          <>
            <Text label={F.language} value={draft.language} onChange={(language) => setDraft({ language })} />
            <label className="field">
              <span className="label">{F.code}</span>
              <textarea
                className={`textarea mono ${styles.codeInput}`}
                rows={8}
                value={draft.code}
                onChange={(e) => setDraft({ code: e.target.value })}
              />
            </label>
            <Text
              label={F.caption}
              value={draft.caption ?? ''}
              onChange={(v) => setDraft({ caption: optional(v) ?? null })}
            />
          </>
        )}
        {draft.layout === SlideLayout.Quote && (
          <>
            <Text label={F.quote} rows={3} value={draft.quote} onChange={(quote) => setDraft({ quote })} />
            <Text
              label={F.attribution}
              value={draft.attribution ?? ''}
              onChange={(v) => setDraft({ attribution: optional(v) ?? null })}
            />
          </>
        )}
        {(!compact || saved?.fields.notes !== undefined) && (
          <label className="field">
            <span className="label">{C.notes}</span>
            <textarea
              className="textarea"
              rows={3}
              placeholder={C.notesPlaceholder}
              value={script}
              onChange={(e) => setDraft({ notes: e.target.value })}
            />
          </label>
        )}
        {invalid && (
          <p role="alert" className="error-text">
            {C.invalid}
          </p>
        )}
        {saved && changed && <SlideChanges edited={saved.fields} latest={current} />}
        {(compact || changed || saved?.error !== undefined) && (
          <div className="row wrap">
            {changed && (
              <Button size="sm" disabled={!!saved?.saving} onClick={discard}>
                {C.discardEdits}
              </Button>
            )}
            <Button disabled={!saved} pending={!!saved?.saving} size="sm" variant="primary" onClick={commit}>
              {M.save}
            </Button>
          </div>
        )}
      </fieldset>
      {saved?.error !== undefined && <ErrorState error={saved.error} />}
    </>
  );
}
