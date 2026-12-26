import { z } from 'zod';
import { SLIDE_TEXT_LIMITS as L, SLIDE_NOTES_MAX_CHARS } from '../../constants/limits.ts';
import { SlideLayout, slideLayoutSchema } from '../../enums/deck.ts';

/** Plain text of a page; `**…**` is the only mark (emphasis, 23 §5.1). */
const text = (max: number) => z.string().trim().min(1).max(max);
const list = (item: z.ZodString, min: number, max: number) => z.array(item).min(min).max(max);

const title = text(L.title).describe('The page title: a statement, not a topic');
const column = z.object({
  heading: text(L.columnHeading),
  bullets: list(text(L.columnBullet), 1, L.columnBullets),
});
const subtitle = text(L.subtitle).optional();
const bullets = list(text(L.bullet), 1, L.bullets);
const cards = z
  .array(z.object({ heading: text(L.cardHeading), body: text(L.cardBody) }))
  .min(L.cardsMin)
  .max(L.cardsMax);
const steps = z
  .array(z.object({ label: text(L.stepLabel), detail: text(L.stepDetail).optional() }))
  .min(L.stepsMin)
  .max(L.stepsMax);
const stats = z
  .array(z.object({ value: text(L.statValue), label: text(L.statLabel) }))
  .min(1)
  .max(L.statsMax);
const columns = list(text(L.tableHeader), L.tableColumnsMin, L.tableColumnsMax);
const rows = z
  .array(z.array(z.string().trim().max(L.tableCell)))
  .min(1)
  .max(L.tableRows);
const language = text(L.codeLanguage).describe('Language of the code, e.g. ts, java, sql');
const code = z.string().min(1);
const caption = text(L.caption).optional();
const quote = text(L.quote);
const attribution = text(L.attribution).optional();

/** 完整页用于制稿、主助手提交、合入手工修改后校验与持久化。 */
export const slideContentSchema = z.discriminatedUnion('layout', [
  z.object({ layout: z.literal(SlideLayout.Cover), title, subtitle }),
  z.object({ layout: z.literal(SlideLayout.Section), title, subtitle }),
  z.object({ layout: z.literal(SlideLayout.Bullets), title, bullets }),
  z.object({ layout: z.literal(SlideLayout.TwoColumn), title, left: column, right: column }),
  z.object({ layout: z.literal(SlideLayout.Cards), title, cards }),
  z.object({ layout: z.literal(SlideLayout.Steps), title, steps }),
  z.object({ layout: z.literal(SlideLayout.Stats), title, stats }),
  z
    .object({ layout: z.literal(SlideLayout.Table), title, columns, rows })
    .refine((t) => t.rows.every((row) => row.length === t.columns.length), {
      message: 'Every row has one cell per column',
      path: ['rows'],
    }),
  z
    .object({ layout: z.literal(SlideLayout.Code), title, language, code, caption })
    .refine((c) => c.code.split('\n').length <= L.codeLines, {
      message: `At most ${L.codeLines} lines`,
      path: ['code'],
    })
    .refine((c) => c.code.split('\n').every((line) => line.length <= L.codeLineChars), {
      message: `Lines of at most ${L.codeLineChars} characters`,
      path: ['code'],
    }),
  z.object({ layout: z.literal(SlideLayout.Quote), quote, attribution }),
  z.object({ layout: z.literal(SlideLayout.Ending), title, subtitle }),
]);
export type SlideContent = z.infer<typeof slideContentSchema>;
/** One layout's content. */
export type SlideContentOf<K extends SlideLayout> = Extract<SlideContent, { layout: K }>;

export const slideNotesSchema = z.string().trim().max(SLIDE_NOTES_MAX_CHARS);

/** 手工修改省略未动的字段。空字符串只对讲稿有意义，可选字段用 null 明确移除。 */
const editColumn = column
  .strict()
  .partial()
  .refine((value) => Object.keys(value).length > 0);
export const slideEditsSchema = z
  .strictObject({
    title,
    subtitle: subtitle.nullable(),
    bullets,
    left: editColumn,
    right: editColumn,
    cards,
    steps,
    stats,
    columns,
    rows,
    language,
    code,
    caption: caption.nullable(),
    quote,
    attribution: attribution.nullable(),
  })
  .partial()
  .extend({ layout: slideLayoutSchema })
  .refine((edit) => !!edit.columns === !!edit.rows, 'A table edit includes both the columns and the rows')
  .refine((edit) => {
    const layout = slideContentSchema.options.find((option) => option.shape.layout.value === edit.layout);
    return layout && Object.keys(edit).every((key) => Object.hasOwn(layout.shape, key));
  }, 'Only fields of the selected layout can be edited');
export type SlideEdits = z.infer<typeof slideEditsSchema>;

/** 表单、预览与写入都以最新页为底。双栏内小标题和要点独立，列表整体编辑。 */
export function applySlideEdits(page: SlideContent, edits: SlideEdits): SlideContent {
  if (page.layout === SlideLayout.Quote)
    return {
      ...page,
      quote: edits.quote ?? page.quote,
      attribution: edits.attribution === null ? undefined : (edits.attribution ?? page.attribution),
    };
  const title = edits.title ?? page.title;
  switch (page.layout) {
    case SlideLayout.Cover:
    case SlideLayout.Section:
    case SlideLayout.Ending:
      return { ...page, title, subtitle: edits.subtitle === null ? undefined : (edits.subtitle ?? page.subtitle) };
    case SlideLayout.Bullets:
      return { ...page, title, bullets: edits.bullets ?? page.bullets };
    case SlideLayout.TwoColumn:
      return {
        ...page,
        title,
        left: { heading: edits.left?.heading ?? page.left.heading, bullets: edits.left?.bullets ?? page.left.bullets },
        right: {
          heading: edits.right?.heading ?? page.right.heading,
          bullets: edits.right?.bullets ?? page.right.bullets,
        },
      };
    case SlideLayout.Cards:
      return { ...page, title, cards: edits.cards ?? page.cards };
    case SlideLayout.Steps:
      return { ...page, title, steps: edits.steps ?? page.steps };
    case SlideLayout.Stats:
      return { ...page, title, stats: edits.stats ?? page.stats };
    case SlideLayout.Table:
      return { ...page, title, columns: edits.columns ?? page.columns, rows: edits.rows ?? page.rows };
    case SlideLayout.Code:
      return {
        ...page,
        title,
        language: edits.language ?? page.language,
        code: edits.code ?? page.code,
        caption: edits.caption === null ? undefined : (edits.caption ?? page.caption),
      };
  }
}

/** A page's title for lists and the outline: the quote of a quote page. */
export const slideHeadline = (content: SlideContent): string =>
  content.layout === SlideLayout.Quote ? content.quote : content.title;
