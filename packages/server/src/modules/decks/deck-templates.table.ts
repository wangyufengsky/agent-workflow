import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** 10 §deck_templates: parsed custom PPT looks; source .pptx files are never stored. */
export const deckTemplatesTable = sqliteTable(
  'deck_templates',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** JSON `SlidePalette`. */
    palette: text('palette').notNull(),
    fontFamily: text('font_family'),
    /** JSON `DeckTemplateDecorationDTO[]`. */
    decorations: text('decorations').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('deck_templates_created_idx').on(t.createdAt)],
);
