import type {
  ListWorkbenchReports,
  WorkbenchEvidenceItemDTO,
  WorkbenchJournalDTO,
  WorkbenchNoteDTO,
  WorkbenchReportDTO,
  WorkbenchSearchHitDTO,
  WorkbenchSearchResponse,
  WorkbenchTemplateKind,
  WorkbenchTodoDTO,
} from '@aw/shared';
import { workbenchReportSchema } from '@aw/shared';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { buildFtsTrigramQuery, extractSnippet } from '../../core/db/fts.ts';
import {
  workbenchJournalsTable as journals,
  workbenchNotesTable as notes,
  workbenchReportsTable as reports,
  workbenchTemplatesTable as templates,
  workbenchTodosTable as todos,
} from './workbench.table.ts';

function parseStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function parseEvidenceArray(raw: string): WorkbenchEvidenceItemDTO[] {
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as WorkbenchEvidenceItemDTO[]) : [];
}

export type StoredTemplateRow = {
  id: string;
  name: string;
  kind: WorkbenchTemplateKind;
  sections: string[];
  prompt: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
};

function toJournal(row: typeof journals.$inferSelect): WorkbenchJournalDTO {
  return {
    date: row.date,
    content: row.content,
    excludedActivityKeys: parseStringArray(row.excludedActivityKeysJson),
    updatedAt: row.updatedAt,
  };
}

function toTodo(row: typeof todos.$inferSelect): WorkbenchTodoDTO {
  return {
    id: row.id,
    date: row.date,
    title: row.title,
    note: row.note,
    status: row.status,
    priority: row.priority,
    projectId: row.projectId,
    linkedTaskId: row.linkedTaskId,
    linkedConversationId: row.linkedConversationId,
    sourceLabel: row.sourceLabel,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toNote(row: typeof notes.$inferSelect): WorkbenchNoteDTO {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    tags: parseStringArray(row.tagsJson),
    projectId: row.projectId,
    pinned: row.pinned,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// 旧版建议只有文本。按原位置读取，不在启动或浏览时改写历史 JSON。
function readSuggestions(raw: string) {
  const value: unknown = JSON.parse(raw);
  return workbenchReportSchema.shape.tomorrowSuggestions.parse(
    Array.isArray(value) ? value.map((item: unknown) => (typeof item === 'string' ? { text: item } : item)) : value,
  );
}

function toReport(row: typeof reports.$inferSelect): WorkbenchReportDTO {
  return {
    id: row.id,
    kind: row.kind,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    title: row.title,
    templateId: row.templateId,
    templateName: row.templateName,
    status: row.status,
    content: row.content,
    evidence: parseEvidenceArray(row.evidenceJson),
    tomorrowSuggestions: readSuggestions(row.tomorrowSuggestionsJson),
    sourceConversationId: row.sourceConversationId,
    trigger: row.trigger,
    manuallyEdited: row.manuallyEdited,
    evidenceAt: row.evidenceAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toTemplate(row: typeof templates.$inferSelect): StoredTemplateRow {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    sections: parseStringArray(row.sectionsJson),
    prompt: row.prompt,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createWorkbenchRepo(db: Db) {
  function reportRows({ kind, status, periodStart, periodEnd }: ListWorkbenchReports) {
    return db
      .select()
      .from(reports)
      .where(
        and(
          kind && eq(reports.kind, kind),
          status && eq(reports.status, status),
          periodStart === undefined ? undefined : eq(reports.periodStart, periodStart),
          periodEnd === undefined ? undefined : eq(reports.periodEnd, periodEnd),
        ),
      )
      .orderBy(desc(reports.periodEnd), desc(reports.updatedAt));
  }

  return {
    latestEvidenceTime() {
      return db.get<{ at: number }>(sql`
        SELECT max(
          coalesce((SELECT max(coalesce(evidence_at, created_at)) FROM workbench_reports), 0),
          coalesce((SELECT max(updated_at) FROM workbench_journals), 0),
          coalesce((SELECT max(updated_at) FROM workbench_todos), 0),
          coalesce((SELECT max(updated_at) FROM workbench_notes), 0)
        ) AS at
      `).at;
    },
    getJournal(date: string): WorkbenchJournalDTO | null {
      const row = db.select().from(journals).where(eq(journals.date, date)).get();
      return row ? toJournal(row) : null;
    },
    listJournalsInRange(from: string, to: string): WorkbenchJournalDTO[] {
      return db
        .select()
        .from(journals)
        .where(and(gte(journals.date, from), lte(journals.date, to)))
        .orderBy(desc(journals.date))
        .all()
        .map(toJournal);
    },
    listAllJournals(): WorkbenchJournalDTO[] {
      return db.select().from(journals).orderBy(desc(journals.date)).all().map(toJournal);
    },
    upsertJournal(
      date: string,
      content: string,
      excludedActivityKeys: string[],
      updatedAt: number,
    ): WorkbenchJournalDTO {
      const excludedActivityKeysJson = JSON.stringify(excludedActivityKeys);
      db.insert(journals)
        .values({ date, content, excludedActivityKeysJson, updatedAt })
        .onConflictDoUpdate({
          target: journals.date,
          set: { content, excludedActivityKeysJson, updatedAt },
        })
        .run();
      return { date, content, excludedActivityKeys, updatedAt };
    },

    getTodo(id: string): WorkbenchTodoDTO | null {
      const row = db.select().from(todos).where(eq(todos.id, id)).get();
      return row ? toTodo(row) : null;
    },
    listTodos(filter: {
      ids?: string[] | undefined;
      date?: string | undefined;
      from?: string | undefined;
      to?: string | undefined;
      projectId?: string | undefined;
      status?: string | undefined;
    }): WorkbenchTodoDTO[] {
      const conds = [];
      if (filter.ids) conds.push(inArray(todos.id, filter.ids));
      if (filter.date) conds.push(eq(todos.date, filter.date));
      if (filter.from) conds.push(gte(todos.date, filter.from));
      if (filter.to) conds.push(lte(todos.date, filter.to));
      if (filter.projectId) conds.push(eq(todos.projectId, filter.projectId));
      if (filter.status) conds.push(eq(todos.status, filter.status as WorkbenchTodoDTO['status']));
      const rows = conds.length
        ? db
            .select()
            .from(todos)
            .where(and(...conds))
            .orderBy(desc(todos.updatedAt), desc(todos.id))
            .all()
        : db.select().from(todos).orderBy(desc(todos.updatedAt), desc(todos.id)).all();
      return rows.map(toTodo);
    },
    insertTodo(row: WorkbenchTodoDTO): WorkbenchTodoDTO {
      db.insert(todos).values(row).run();
      return row;
    },
    updateTodo(id: string, patch: Partial<Omit<WorkbenchTodoDTO, 'id' | 'createdAt'>>): WorkbenchTodoDTO {
      const row = db.update(todos).set(patch).where(eq(todos.id, id)).returning().get();
      if (!row) throw new Error(`Missing todo row ${id}`);
      return toTodo(row);
    },
    deleteTodo(id: string): boolean {
      return db.delete(todos).where(eq(todos.id, id)).run().changes > 0;
    },

    getNote(id: string): WorkbenchNoteDTO | null {
      const row = db.select().from(notes).where(eq(notes.id, id)).get();
      return row ? toNote(row) : null;
    },
    listNotes(
      filter: {
        id?: string | undefined;
        projectId?: string | undefined;
        tag?: string | undefined;
        pinnedOnly?: boolean | undefined;
      } = {},
    ): WorkbenchNoteDTO[] {
      const conds = [];
      if (filter.id) conds.push(eq(notes.id, filter.id));
      if (filter.projectId) conds.push(eq(notes.projectId, filter.projectId));
      if (filter.pinnedOnly) conds.push(eq(notes.pinned, true));
      const rows = (
        conds.length
          ? db
              .select()
              .from(notes)
              .where(and(...conds))
              .orderBy(desc(notes.pinned), desc(notes.updatedAt))
              .all()
          : db.select().from(notes).orderBy(desc(notes.pinned), desc(notes.updatedAt)).all()
      ).map(toNote);
      return filter.tag ? rows.filter((n) => n.tags.includes(filter.tag as string)) : rows;
    },
    insertNote(row: WorkbenchNoteDTO): WorkbenchNoteDTO {
      db.insert(notes)
        .values({
          id: row.id,
          title: row.title,
          content: row.content,
          tagsJson: JSON.stringify(row.tags),
          projectId: row.projectId,
          pinned: row.pinned,
          sourceType: row.sourceType,
          sourceId: row.sourceId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })
        .run();
      return row;
    },
    updateNote(id: string, patch: Partial<Omit<WorkbenchNoteDTO, 'id' | 'createdAt'>>): WorkbenchNoteDTO {
      const row = db
        .update(notes)
        .set({
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.content === undefined ? {} : { content: patch.content }),
          ...(patch.tags === undefined ? {} : { tagsJson: JSON.stringify(patch.tags) }),
          ...(patch.projectId === undefined ? {} : { projectId: patch.projectId }),
          ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
          ...(patch.sourceType === undefined ? {} : { sourceType: patch.sourceType }),
          ...(patch.sourceId === undefined ? {} : { sourceId: patch.sourceId }),
          ...(patch.updatedAt === undefined ? {} : { updatedAt: patch.updatedAt }),
        })
        .where(eq(notes.id, id))
        .returning()
        .get();
      if (!row) throw new Error(`Missing note row ${id}`);
      return toNote(row);
    },
    deleteNote(id: string): boolean {
      return db.delete(notes).where(eq(notes.id, id)).run().changes > 0;
    },

    getTemplate(id: string): StoredTemplateRow | null {
      const row = db.select().from(templates).where(eq(templates.id, id)).get();
      return row ? toTemplate(row) : null;
    },
    listTemplates(kind?: WorkbenchTemplateKind): StoredTemplateRow[] {
      const rows = kind
        ? db
            .select()
            .from(templates)
            .where(eq(templates.kind, kind))
            .orderBy(desc(templates.isDefault), desc(templates.updatedAt))
            .all()
        : db.select().from(templates).orderBy(desc(templates.isDefault), desc(templates.updatedAt)).all();
      return rows.map(toTemplate);
    },
    clearDefaultTemplates(kind: WorkbenchTemplateKind): void {
      db.update(templates).set({ isDefault: false }).where(eq(templates.kind, kind)).run();
    },
    insertTemplate(row: StoredTemplateRow): StoredTemplateRow {
      db.insert(templates)
        .values({
          id: row.id,
          name: row.name,
          kind: row.kind,
          sectionsJson: JSON.stringify(row.sections),
          prompt: row.prompt,
          isDefault: row.isDefault,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })
        .run();
      return row;
    },
    updateTemplate(id: string, patch: Partial<Omit<StoredTemplateRow, 'id' | 'createdAt'>>): StoredTemplateRow {
      const row = db
        .update(templates)
        .set({
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
          ...(patch.sections === undefined ? {} : { sectionsJson: JSON.stringify(patch.sections) }),
          ...(patch.prompt === undefined ? {} : { prompt: patch.prompt }),
          ...(patch.isDefault === undefined ? {} : { isDefault: patch.isDefault }),
          ...(patch.updatedAt === undefined ? {} : { updatedAt: patch.updatedAt }),
        })
        .where(eq(templates.id, id))
        .returning()
        .get();
      if (!row) throw new Error(`Missing template row ${id}`);
      return toTemplate(row);
    },
    deleteTemplate(id: string): boolean {
      return db.delete(templates).where(eq(templates.id, id)).run().changes > 0;
    },

    getReport(id: string): WorkbenchReportDTO | null {
      const row = db.select().from(reports).where(eq(reports.id, id)).get();
      return row ? toReport(row) : null;
    },
    listReports(filter: ListWorkbenchReports = {}): WorkbenchReportDTO[] {
      return reportRows(filter)
        .limit(filter.limit ?? 100)
        .all()
        .map(toReport);
    },
    listAllReports(): WorkbenchReportDTO[] {
      return reportRows({}).all().map(toReport);
    },
    reportsByPeriod(kind: WorkbenchReportDTO['kind'], periodStart: string, periodEnd: string): WorkbenchReportDTO[] {
      return reportRows({ kind, periodStart, periodEnd }).all().map(toReport);
    },
    insertReport(row: WorkbenchReportDTO): WorkbenchReportDTO {
      db.insert(reports)
        .values({
          id: row.id,
          kind: row.kind,
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
          title: row.title,
          templateId: row.templateId,
          templateName: row.templateName,
          status: row.status,
          content: row.content,
          evidenceJson: JSON.stringify(row.evidence),
          tomorrowSuggestionsJson: JSON.stringify(row.tomorrowSuggestions),
          sourceConversationId: row.sourceConversationId,
          trigger: row.trigger,
          manuallyEdited: row.manuallyEdited,
          evidenceAt: row.evidenceAt,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })
        .run();
      return row;
    },
    updateReport(id: string, patch: Partial<Omit<WorkbenchReportDTO, 'id' | 'createdAt'>>): WorkbenchReportDTO {
      const row = db
        .update(reports)
        .set({
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
          ...(patch.periodStart === undefined ? {} : { periodStart: patch.periodStart }),
          ...(patch.periodEnd === undefined ? {} : { periodEnd: patch.periodEnd }),
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.templateId === undefined ? {} : { templateId: patch.templateId }),
          ...(patch.templateName === undefined ? {} : { templateName: patch.templateName }),
          ...(patch.status === undefined ? {} : { status: patch.status }),
          ...(patch.content === undefined ? {} : { content: patch.content }),
          ...(patch.evidence === undefined ? {} : { evidenceJson: JSON.stringify(patch.evidence) }),
          ...(patch.tomorrowSuggestions === undefined
            ? {}
            : { tomorrowSuggestionsJson: JSON.stringify(patch.tomorrowSuggestions) }),
          ...(patch.sourceConversationId === undefined ? {} : { sourceConversationId: patch.sourceConversationId }),
          ...(patch.trigger === undefined ? {} : { trigger: patch.trigger }),
          manuallyEdited: patch.manuallyEdited,
          evidenceAt: patch.evidenceAt,
          ...(patch.updatedAt === undefined ? {} : { updatedAt: patch.updatedAt }),
        })
        .where(eq(reports.id, id))
        .returning()
        .get();
      if (!row) throw new Error(`Missing report row ${id}`);
      return toReport(row);
    },
    deleteReport(id: string): boolean {
      return db.delete(reports).where(eq(reports.id, id)).run().changes > 0;
    },

    search(query: string, limit = 12): WorkbenchSearchResponse {
      const fts = buildFtsTrigramQuery(query);
      const needle = query.trim().toLowerCase();

      const noteRows =
        fts !== null
          ? db.all<{ id: string; title: string; content: string; updatedAt: number }>(sql`
              SELECT n.id AS id, n.title AS title, n.content AS content, n.updated_at AS updatedAt
              FROM workbench_notes_fts AS f
              JOIN workbench_notes AS n ON n.id = f.note_id
              WHERE workbench_notes_fts MATCH ${fts}
              ORDER BY bm25(workbench_notes_fts), n.updated_at DESC
              LIMIT ${limit}
            `)
          : db.all<{ id: string; title: string; content: string; updatedAt: number }>(sql`
              SELECT id, title, content, updated_at AS updatedAt
              FROM workbench_notes
              WHERE instr(lower(title), ${needle}) > 0
                 OR instr(lower(content), ${needle}) > 0
                 OR instr(lower(tags_json), ${needle}) > 0
              ORDER BY pinned DESC, updated_at DESC
              LIMIT ${limit}
            `);

      const journalRows =
        fts !== null
          ? db.all<{ date: string; content: string; updatedAt: number }>(sql`
              SELECT j.date AS date, j.content AS content, j.updated_at AS updatedAt
              FROM workbench_journals_fts AS f
              JOIN workbench_journals AS j ON j.date = f.journal_date
              WHERE workbench_journals_fts MATCH ${fts}
              ORDER BY bm25(workbench_journals_fts), j.date DESC
              LIMIT ${limit}
            `)
          : db.all<{ date: string; content: string; updatedAt: number }>(sql`
              SELECT date, content, updated_at AS updatedAt
              FROM workbench_journals
              WHERE instr(lower(content), ${needle}) > 0
              ORDER BY date DESC
              LIMIT ${limit}
            `);

      const todoRows =
        fts !== null
          ? db.all<{ id: string; date: string; title: string; note: string; updatedAt: number }>(sql`
              SELECT t.id AS id, t.date AS date, t.title AS title, t.note AS note, t.updated_at AS updatedAt
              FROM workbench_todos_fts AS f
              JOIN workbench_todos AS t ON t.id = f.todo_id
              WHERE workbench_todos_fts MATCH ${fts}
              ORDER BY bm25(workbench_todos_fts), t.updated_at DESC
              LIMIT ${limit}
            `)
          : db.all<{ id: string; date: string; title: string; note: string; updatedAt: number }>(sql`
              SELECT id, date, title, note, updated_at AS updatedAt
              FROM workbench_todos
              WHERE instr(lower(title), ${needle}) > 0 OR instr(lower(note), ${needle}) > 0
              ORDER BY date DESC, updated_at DESC
              LIMIT ${limit}
            `);

      const reportRows =
        fts !== null
          ? db.all<{ id: string; periodStart: string; title: string; content: string; updatedAt: number }>(sql`
              SELECT r.id AS id, r.period_start AS periodStart, r.title AS title, r.content AS content, r.updated_at AS updatedAt
              FROM workbench_reports_fts AS f
              JOIN workbench_reports AS r ON r.id = f.report_id
              WHERE workbench_reports_fts MATCH ${fts}
              ORDER BY bm25(workbench_reports_fts), r.updated_at DESC
              LIMIT ${limit}
            `)
          : db.all<{ id: string; periodStart: string; title: string; content: string; updatedAt: number }>(sql`
              SELECT id, period_start AS periodStart, title, content, updated_at AS updatedAt
              FROM workbench_reports
              WHERE instr(lower(title), ${needle}) > 0 OR instr(lower(content), ${needle}) > 0
              ORDER BY period_end DESC, updated_at DESC
              LIMIT ${limit}
            `);

      const notesHits: WorkbenchSearchHitDTO[] = noteRows.map((r) => ({
        kind: 'note',
        id: r.id,
        date: null,
        title: r.title,
        snippet: extractSnippet(r.content || r.title, query),
        updatedAt: r.updatedAt,
      }));
      const journalHits: WorkbenchSearchHitDTO[] = journalRows.map((r) => ({
        kind: 'journal',
        id: r.date,
        date: r.date,
        title: `${r.date} 工作志`,
        snippet: extractSnippet(r.content, query),
        updatedAt: r.updatedAt,
      }));
      const todoHits: WorkbenchSearchHitDTO[] = todoRows.map((r) => ({
        kind: 'todo',
        id: r.id,
        date: r.date,
        title: r.title,
        snippet: extractSnippet(r.note || r.title, query),
        updatedAt: r.updatedAt,
      }));
      const reportHits: WorkbenchSearchHitDTO[] = reportRows.map((r) => ({
        kind: 'report',
        id: r.id,
        date: r.periodStart,
        title: r.title,
        snippet: extractSnippet(r.content || r.title, query),
        updatedAt: r.updatedAt,
      }));

      return { query, notes: notesHits, journals: journalHits, todos: todoHits, reports: reportHits };
    },
  };
}

export type WorkbenchRepo = ReturnType<typeof createWorkbenchRepo>;
