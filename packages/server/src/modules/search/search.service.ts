import type {
  UnifiedDesignHitDTO,
  UnifiedKnowledgeHitDTO,
  UnifiedMemoryHitDTO,
  UnifiedSearchResponse,
} from '@aw/shared';
import { sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { buildFtsTrigramQuery, extractSnippet } from '../../core/db/fts.ts';

const DEFAULT_LIMIT = 8;

export function createSearchService({ db }: { db: Db }) {
  function searchMemories(q: string, ftsQuery: string | null, limit: number): UnifiedMemoryHitDTO[] {
    const rows =
      ftsQuery !== null
        ? db.all<{ id: string; projectId: string | null; content: string; updatedAt: number }>(sql`
            SELECT m.id AS id, m.project_id AS projectId, m.content AS content, m.updated_at AS updatedAt
            FROM assistant_memories_fts AS f
            JOIN assistant_memories AS m ON m.id = f.memory_id
            WHERE assistant_memories_fts MATCH ${ftsQuery}
            ORDER BY bm25(assistant_memories_fts), m.updated_at DESC
            LIMIT ${limit}
          `)
        : db.all<{ id: string; projectId: string | null; content: string; updatedAt: number }>(sql`
            SELECT id, project_id AS projectId, content, updated_at AS updatedAt
            FROM assistant_memories
            WHERE instr(lower(content), lower(${q})) > 0
            ORDER BY updated_at DESC
            LIMIT ${limit}
          `);
    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      snippet: extractSnippet(row.content, q),
      updatedAt: row.updatedAt,
    }));
  }

  function searchKnowledge(q: string, ftsQuery: string | null, limit: number): UnifiedKnowledgeHitDTO[] {
    const turnRows =
      ftsQuery !== null
        ? db.all<{
            conversationId: string;
            projectId: string;
            title: string;
            turnId: string;
            question: string;
            answer: string;
            updatedAt: number;
          }>(sql`
            SELECT
              c.id AS conversationId,
              c.project_id AS projectId,
              c.title AS title,
              f.turn_id AS turnId,
              f.question AS question,
              f.answer AS answer,
              c.updated_at AS updatedAt
            FROM knowledge_turns_fts AS f
            JOIN knowledge_conversations AS c ON c.id = f.conversation_id
            WHERE knowledge_turns_fts MATCH ${ftsQuery}
            ORDER BY bm25(knowledge_turns_fts), c.updated_at DESC
            LIMIT ${limit}
          `)
        : db.all<{
            conversationId: string;
            projectId: string;
            title: string;
            turnId: string;
            question: string;
            answer: string;
            updatedAt: number;
          }>(sql`
            SELECT
              c.id AS conversationId,
              c.project_id AS projectId,
              c.title AS title,
              t.id AS turnId,
              t.question AS question,
              COALESCE(t.answer, '') AS answer,
              c.updated_at AS updatedAt
            FROM knowledge_turns AS t
            JOIN knowledge_conversations AS c ON c.id = t.conversation_id
            WHERE instr(lower(t.question), lower(${q})) > 0
               OR instr(lower(COALESCE(t.answer, '')), lower(${q})) > 0
            ORDER BY c.updated_at DESC, t.seq DESC
            LIMIT ${limit}
          `);

    const titleRows = db.all<{ conversationId: string; projectId: string; title: string; updatedAt: number }>(sql`
      SELECT id AS conversationId, project_id AS projectId, title, updated_at AS updatedAt
      FROM knowledge_conversations
      WHERE instr(lower(title), lower(${q})) > 0
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `);

    // 轮次命中优先，同一问答的不同轮次都可以直接打开。
    const results: UnifiedKnowledgeHitDTO[] = turnRows.map((row) => {
      const source = row.question.toLowerCase().includes(q.toLowerCase()) ? row.question : row.answer || row.question;
      return {
        conversationId: row.conversationId,
        projectId: row.projectId,
        title: row.title,
        turnId: row.turnId,
        snippet: extractSnippet(source, q),
        updatedAt: row.updatedAt,
      };
    });
    for (const row of titleRows) {
      if (results.length >= limit) break;
      if (!results.some((hit) => hit.conversationId === row.conversationId))
        results.push({ ...row, turnId: null, snippet: row.title });
    }
    return results;
  }

  function searchDesigns(q: string, ftsQuery: string | null, limit: number): UnifiedDesignHitDTO[] {
    const sectionRows =
      ftsQuery !== null
        ? db.all<{
            designId: string;
            projectId: string | null;
            designTitle: string;
            sectionId: string;
            sectionTitle: string;
            summary: string;
            updatedAt: number;
          }>(sql`
            SELECT
              d.id AS designId,
              d.project_id AS projectId,
              d.title AS designTitle,
              f.section_id AS sectionId,
              f.title AS sectionTitle,
              f.summary AS summary,
              d.updated_at AS updatedAt
            FROM design_sections_fts AS f
            JOIN project_designs AS d ON d.id = f.design_id
            WHERE design_sections_fts MATCH ${ftsQuery}
            ORDER BY bm25(design_sections_fts), d.updated_at DESC
            LIMIT ${limit}
          `)
        : db.all<{
            designId: string;
            projectId: string | null;
            designTitle: string;
            sectionId: string;
            sectionTitle: string;
            summary: string;
            updatedAt: number;
          }>(sql`
            SELECT
              d.id AS designId,
              d.project_id AS projectId,
              d.title AS designTitle,
              s.id AS sectionId,
              s.title AS sectionTitle,
              s.summary AS summary,
              d.updated_at AS updatedAt
            FROM design_sections AS s
            JOIN project_designs AS d ON d.id = s.design_id
            WHERE instr(lower(s.title), lower(${q})) > 0 OR instr(lower(s.summary), lower(${q})) > 0
            ORDER BY d.updated_at DESC, s.seq ASC
            LIMIT ${limit}
          `);

    const titleRows = db.all<{ designId: string; projectId: string | null; designTitle: string; updatedAt: number }>(
      sql`
        SELECT id AS designId, project_id AS projectId, title AS designTitle, updated_at AS updatedAt
        FROM project_designs
        WHERE instr(lower(title), lower(${q})) > 0
        ORDER BY updated_at DESC
        LIMIT ${limit}
      `,
    );

    const results: UnifiedDesignHitDTO[] = [];
    for (const row of sectionRows) {
      if (results.length >= limit) break;
      const source = row.sectionTitle.toLowerCase().includes(q.toLowerCase()) ? row.sectionTitle : row.summary;
      results.push({
        designId: row.designId,
        projectId: row.projectId,
        designTitle: row.designTitle,
        sectionId: row.sectionId,
        sectionTitle: row.sectionTitle,
        snippet: extractSnippet(source || row.sectionTitle, q),
        updatedAt: row.updatedAt,
      });
    }
    for (const row of titleRows) {
      if (results.length >= limit) break;
      if (results.some((hit) => hit.designId === row.designId)) continue;
      results.push({
        designId: row.designId,
        projectId: row.projectId,
        designTitle: row.designTitle,
        sectionId: null,
        sectionTitle: null,
        snippet: row.designTitle,
        updatedAt: row.updatedAt,
      });
    }
    return results;
  }

  return {
    unified(query: string, limit = DEFAULT_LIMIT): UnifiedSearchResponse {
      const q = query.trim();
      const ftsQuery = buildFtsTrigramQuery(q);
      return {
        slides: db.all<UnifiedSearchResponse['slides'][number]>(sql`
          SELECT d.id AS deckId, s.id AS slideId, d.title AS deckTitle, s.seq,
            coalesce(json_extract(s.content, '$.title'), s.title) AS title
          FROM deck_slides AS s JOIN decks AS d ON d.id = s.deck_id
          WHERE instr(lower(coalesce(json_extract(s.content, '$.title'), s.title)), lower(${q})) > 0
          ORDER BY d.updated_at DESC, s.seq LIMIT ${limit}
        `),
        nodes: db.all<UnifiedSearchResponse['nodes'][number]>(sql`
          SELECT t.id AS taskId, n.id AS nodeId, t.key AS taskKey, t.title AS taskTitle, n.title AS title
          FROM nodes AS n JOIN tasks AS t ON t.id = n.task_id
          WHERE t.archived_at IS NULL AND instr(lower(n.title), lower(${q})) > 0
          ORDER BY t.updated_at DESC, n.id LIMIT ${limit}
        `),
        memories: searchMemories(q, ftsQuery, limit),
        knowledge: searchKnowledge(q, ftsQuery, limit),
        designs: searchDesigns(q, ftsQuery, limit),
      };
    },
  };
}

export type SearchService = ReturnType<typeof createSearchService>;
