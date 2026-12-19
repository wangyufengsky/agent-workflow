import {
  type DeckTemplatePalette,
  type DeckTemplateRoles,
  deckTemplatePaletteSchema,
  deckTemplateRolesSchema,
} from '@aw/shared';
import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import { decksTable, deckTemplatesTable } from './decks.table.ts';

type TemplateRow = typeof deckTemplatesTable.$inferSelect;

export type DeckTemplateRecord = Omit<TemplateRow, 'palette' | 'roles'> & {
  palette: DeckTemplatePalette;
  roles: DeckTemplateRoles;
};

const json = <T>(schema: z.ZodType<T>, value: string): T => schema.parse(JSON.parse(value));

const toRecord = ({ palette, roles, ...row }: TemplateRow): DeckTemplateRecord => ({
  ...row,
  palette: json(deckTemplatePaletteSchema, palette),
  roles: json(deckTemplateRolesSchema, roles),
});

export function createDeckTemplatesRepo(db: DbExecutor) {
  const t = deckTemplatesTable;
  const d = decksTable;

  return {
    list(): DeckTemplateRecord[] {
      return db.select().from(t).orderBy(desc(t.updatedAt), desc(t.id)).all().map(toRecord);
    },
    find(id: string): DeckTemplateRecord | undefined {
      const row = db.select().from(t).where(eq(t.id, id)).get();
      return row === undefined ? undefined : toRecord(row);
    },
    insert(record: DeckTemplateRecord): void {
      db.insert(t)
        .values({
          ...record,
          palette: JSON.stringify(record.palette),
          roles: JSON.stringify(record.roles),
        })
        .run();
    },
    update(id: string, patch: Partial<Pick<DeckTemplateRecord, 'name' | 'palette' | 'roles' | 'updatedAt'>>): void {
      const { palette, roles, ...rest } = patch;
      db.update(t)
        .set({
          ...rest,
          ...(palette === undefined ? {} : { palette: JSON.stringify(palette) }),
          ...(roles === undefined ? {} : { roles: JSON.stringify(roles) }),
        })
        .where(eq(t.id, id))
        .run();
    },
    clearDeckReferences(templateId: string): void {
      db.update(d).set({ templateId: null }).where(eq(d.templateId, templateId)).run();
    },
    delete(id: string): void {
      db.delete(t).where(eq(t.id, id)).run();
    },
  };
}

export type DeckTemplatesRepo = ReturnType<typeof createDeckTemplatesRepo>;
