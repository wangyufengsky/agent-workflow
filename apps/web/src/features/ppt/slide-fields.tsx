import { type SlideContent, type SlideContentOf, SlideLayout, slideContentSchema } from '@aw/shared';
import { useId, useState } from 'react';
import { create } from 'zustand';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { MATERIALS_COPY as M } from '../../copy/collaboration-materials.ts';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import styles from './ppt.module.css';
import { useUpdateSlide } from './ppt.queries.ts';

type Draft = { content: SlideContent; notes: string };
const usePageDrafts = create<Record<string, Draft | undefined>>(() => ({}));
export const pageKey = (deckId: string, slideId: string) => `${deckId}:${slideId}`;
export const hasPageDraft = (key: string) => !!usePageDrafts.getState()[key];
const F = C.field;
const CELL_SEPARATOR = '|';

// 输入过程中保留空行、空格和分隔符，只有提交时才忽略空行、按原 schema 整理文字。
const lines = (text: string) => text.split('\n');
const cells = (line: string) => line.split(CELL_SEPARATOR);
const optional = (text: string) => (text.trim() === '' ? undefined : text);

function withoutBlankLines(draft: SlideContent) {
  const filled = (text: string) => text.trim() !== '';
  switch (draft.layout) {
    case SlideLayout.Bullets:
      return { ...draft, bullets: draft.bullets.filter(filled) };
    case SlideLayout.TwoColumn:
      return {
        ...draft,
        left: { ...draft.left, bullets: draft.left.bullets.filter(filled) },
        right: { ...draft.right, bullets: draft.right.bullets.filter(filled) },
      };
    case SlideLayout.Table:
      return { ...draft, rows: draft.rows.filter((row) => row.length > 1 || row.some(filled)) };
    default:
      return draft;
  }
}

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

export function SlideFields({
  id,
  slideId,
  content,
  notes,
  disabled,
  compact = false,
}: {
  id: string;
  slideId: string;
  content: SlideContent;
  notes: string;
  disabled: boolean;
  compact?: boolean;
}) {
  const key = pageKey(id, slideId);
  const saved = usePageDrafts((s) => s[key]);
  const draft = saved?.content ?? content;
  const script = saved?.notes ?? notes;
  const change = (value: Draft | undefined) => usePageDrafts.setState({ [key]: value });
  const setDraft = (next: SlideContent) => change({ content: next, notes: script });
  const update = useUpdateSlide(() => {
    // 保存过程中可能已切走，或已在另一处输入了下一次修改。
    if (usePageDrafts.getState()[key] === saved) change(undefined);
  });
  const [invalid, setInvalid] = useState(false);

  const setColumn = (
    d: SlideContentOf<'two_column'>,
    side: 'left' | 'right',
    column: SlideContentOf<'two_column'>['left'],
  ) => setDraft(side === 'left' ? { ...d, left: column } : { ...d, right: column });

  const commit = () => {
    if (!saved) return;
    const parsed = slideContentSchema.safeParse(withoutBlankLines(draft));
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    if (script === notes && JSON.stringify(parsed.data) === JSON.stringify(content)) change(undefined);
    else update.mutate({ id, slideId, content: parsed.data, notes: script });
  };

  const titleField = draft.layout !== SlideLayout.Quote && (
    <Text label={F.title} value={draft.title} onChange={(title) => setDraft({ ...draft, title })} />
  );

  return (
    <>
      <fieldset
        className={styles.fields}
        disabled={disabled || update.isPending}
        onBlur={(e) => {
          if (!compact && !e.currentTarget.contains(e.relatedTarget)) commit();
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
            onChange={(v) => setDraft({ ...draft, subtitle: optional(v) })}
          />
        )}
        {draft.layout === SlideLayout.Bullets && (
          <Text
            label={compact ? M.bullets : F.bullets}
            rows={6}
            value={draft.bullets.join('\n')}
            onChange={(v) => setDraft({ ...draft, bullets: lines(v) })}
          />
        )}
        {draft.layout === SlideLayout.TwoColumn &&
          (['left', 'right'] as const).map((side) => (
            <div key={side} className="col">
              <span className="sub-label">{side === 'left' ? F.left : F.right}</span>
              <Text
                label={F.heading}
                value={draft[side].heading}
                onChange={(heading) => setColumn(draft, side, { ...draft[side], heading })}
              />
              <Text
                label={F.bullets}
                rows={4}
                value={draft[side].bullets.join('\n')}
                onChange={(v) => setColumn(draft, side, { ...draft[side], bullets: lines(v) })}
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
                  setDraft({ ...draft, cards: draft.cards.map((c, j) => (j === i ? { ...c, heading } : c)) })
                }
              />
              <Text
                label={`${F.body} ${i + 1}`}
                rows={2}
                value={card.body}
                onChange={(body) =>
                  setDraft({ ...draft, cards: draft.cards.map((c, j) => (j === i ? { ...c, body } : c)) })
                }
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
                onChange={(label) =>
                  setDraft({ ...draft, steps: draft.steps.map((s, j) => (j === i ? { ...s, label } : s)) })
                }
              />
              <Text
                label={`${F.detail} ${i + 1}`}
                value={step.detail ?? ''}
                onChange={(v) =>
                  setDraft({
                    ...draft,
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
                onChange={(value) =>
                  setDraft({ ...draft, stats: draft.stats.map((s, j) => (j === i ? { ...s, value } : s)) })
                }
              />
              <Text
                label={`${F.statLabel} ${i + 1}`}
                value={stat.label}
                onChange={(label) =>
                  setDraft({ ...draft, stats: draft.stats.map((s, j) => (j === i ? { ...s, label } : s)) })
                }
              />
            </div>
          ))}
        {draft.layout === SlideLayout.Table && (
          <>
            <Text
              label={F.columns}
              value={draft.columns.join(CELL_SEPARATOR)}
              onChange={(v) => setDraft({ ...draft, columns: cells(v) })}
            />
            <Text
              label={F.rows}
              rows={6}
              value={draft.rows.map((row) => row.join(CELL_SEPARATOR)).join('\n')}
              onChange={(v) => setDraft({ ...draft, rows: lines(v).map(cells) })}
            />
          </>
        )}
        {draft.layout === SlideLayout.Code && (
          <>
            <Text label={F.language} value={draft.language} onChange={(language) => setDraft({ ...draft, language })} />
            <label className="field">
              <span className="label">{F.code}</span>
              <textarea
                className={`textarea mono ${styles.codeInput}`}
                rows={8}
                value={draft.code}
                onChange={(e) => setDraft({ ...draft, code: e.target.value })}
              />
            </label>
            <Text
              label={F.caption}
              value={draft.caption ?? ''}
              onChange={(v) => setDraft({ ...draft, caption: optional(v) })}
            />
          </>
        )}
        {draft.layout === SlideLayout.Quote && (
          <>
            <Text label={F.quote} rows={3} value={draft.quote} onChange={(quote) => setDraft({ ...draft, quote })} />
            <Text
              label={F.attribution}
              value={draft.attribution ?? ''}
              onChange={(v) => setDraft({ ...draft, attribution: optional(v) })}
            />
          </>
        )}
        {invalid && <p className="error-text">{C.invalid}</p>}
        {compact && (
          <Button disabled={!saved} size="sm" variant="primary" onClick={commit}>
            {M.save}
          </Button>
        )}
      </fieldset>
      {!compact && (
        <label className="field">
          <span className="label">{C.notes}</span>
          <textarea
            className="textarea"
            rows={3}
            placeholder={C.notesPlaceholder}
            value={script}
            disabled={disabled}
            onChange={(e) => change({ content: draft, notes: e.target.value })}
            onBlur={commit}
          />
        </label>
      )}
      {update.isError && <ErrorState error={update.error} />}
    </>
  );
}
