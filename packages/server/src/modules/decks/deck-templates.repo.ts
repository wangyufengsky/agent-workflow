import {
  type DeckTemplateDTO,
  deckSlidePaletteSchema,
  deckTemplateDecorationSchema,
  deckTemplateSchema,
} from '@aw/shared';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import { deckTemplatesTable } from './deck-templates.table.ts';

type TemplateRow = typeof deckTemplatesTable.$inferSelect;
const decorationsSchema = z.array(deckTemplateDecorationSchema);
const json = <T>(schema: z.ZodType<T>, value: string): T => schema.parse(JSON.parse(value));

const toTemplate = (row: TemplateRow): DeckTemplateDTO =>
  deckTemplateSchema.parse({
    id: row.id,
    name: row.name,
    palette: json(deckSlidePaletteSchema, row.palette),
    fontFamily: row.fontFamily,
    decorations: json(decorationsSchema, row.decorations),
    createdAt: row.createdAt,
  });

export function createDeckTemplatesRepo(db: DbExecutor) {
  const t = deckTemplatesTable;
  return {
    insert(template: DeckTemplateDTO): void {
      db.insert(t)
        .values({
          id: template.id,
          name: template.name,
          palette: JSON.stringify(template.palette),
          fontFamily: template.fontFamily,
          decorations: JSON.stringify(template.decorations),
          createdAt: template.createdAt,
        })
        .run();
    },
    /** Newest first; template names do not need to be unique. */
    list(): DeckTemplateDTO[] {
      return db.select().from(t).orderBy(desc(t.createdAt), desc(t.id)).all().map(toTemplate);
    },
    find(id: string): DeckTemplateDTO | undefined {
      const row = db.select().from(t).where(eq(t.id, id)).get();
      return row === undefined ? undefined : toTemplate(row);
    },
    count(): number {
      return db.select({ id: t.id }).from(t).all().length;
    },
    delete(id: string): void {
      db.delete(t).where(eq(t.id, id)).run();
    },
  };
}
