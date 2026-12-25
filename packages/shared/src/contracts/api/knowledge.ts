import { z } from 'zod';
import {
  KNOWLEDGE_ANSWER_MAX_CHARS,
  KNOWLEDGE_MAX_CITATIONS,
  KNOWLEDGE_QUESTION_MAX_CHARS,
  KNOWLEDGE_TASK_EXCERPT_MAX_CHARS,
  LIST_PAGE_DEFAULT,
  LIST_PAGE_MAX,
} from '../../constants/limits.ts';
import { CitationType, designCitationStateSchema, knowledgeTurnStatusSchema } from '../../enums/knowledge.ts';
import { PermissionMode, permissionModeSchema } from '../../enums/system.ts';
import { errorInfoSchema } from '../../errors/codes.ts';
import { designCitationExcerptSchema, designCitationInputFields } from '../design/citation.ts';
import { dbQueryOutputSchema } from '../mcp/db-tools.ts';
import { attemptSummarySchema } from './attempts.ts';
import { codeLocationSchema, codeSourceFields, singleCodeSource } from './code-source.ts';
import { dbSelectionSchema } from './databases.ts';

/** What a conversation's questions may draw on (18 §2.1); fixed once the conversation starts (D67). */
export const knowledgeSourcesSchema = z
  .object({
    code: z.boolean(),
    docs: z.boolean(),
    database: z.boolean(),
    web: z.boolean(),
    design: z.boolean().optional(),
  })
  .refine((s) => s.code || s.docs || s.database || s.design === true, {
    message: 'Select at least one of code, docs, database or design',
    path: ['code'],
  });
export type KnowledgeSources = z.infer<typeof knowledgeSourcesSchema>;

/** 数据库、网页与已保存的设计不授予检出文件访问权限。 */
export function knowledgeUsesProjectFiles(sources: KnowledgeSources) {
  return sources.code || sources.docs;
}

const question = z.string().trim().min(1).max(KNOWLEDGE_QUESTION_MAX_CHARS);
/**
 * The model of one AI turn the user starts (D67 ④): `provider/model`, null for opencode's default, left out for
 * `ai.defaultModel` (the assistant's calls). PPT work takes the same choice (23 §2.3).
 */
export const modelChoiceSchema = z
  .string()
  .regex(/^[^/]+\/.+$/, 'provider/model')
  .nullable()
  .optional();
const model = modelChoiceSchema;

const designCitationSchema = z.object({
  type: z.literal(CitationType.Design),
  projectId: z.string(),
  ...designCitationInputFields,
  title: z.string(),
  excerpt: designCitationExcerptSchema,
});

/** A stored citation (18 §6.1): numbered by its position in the turn, from 1. */
export const citationSchema = z.discriminatedUnion('type', [
  designCitationSchema,
  z.object({
    type: z.literal(CitationType.File),
    path: z.string(),
    startLine: z.number(),
    endLine: z.number(),
    source: z.enum(['code', 'docs']),
    /** The cited lines when the answer was given, cut to `KNOWLEDGE_EXCERPT_MAX_CHARS`. */
    excerpt: z.string(),
  }),
  z.object({
    type: z.literal(CitationType.Database),
    connection: z.string(),
    database: dbSelectionSchema,
    sql: z.string(),
  }),
  z.object({
    type: z.literal(CitationType.Web),
    url: z.string(),
    title: z.string().nullable(),
    /**
     * What the page said when the researcher read it with the browser, cut to `KNOWLEDGE_EXCERPT_MAX_CHARS`; null
     * when it read the page otherwise (`webfetch`) or before v1.3 (29 §2.8).
     */
    excerpt: z.string().nullable().default(null),
  }),
]);
export type CitationDTO = z.infer<typeof citationSchema>;

export const knowledgeTurnSchema = z.object({
  codeLocation: codeLocationSchema.optional(),
  id: z.string(),
  seq: z.number(),
  question: z.string(),
  status: knowledgeTurnStatusSchema,
  /** The turn's model, recorded on its research attempt; null is opencode's default. */
  model: z.string().nullable(),
  /** Progress, error and timing; the research process is this attempt's transcript. */
  attempt: attemptSummarySchema,
  /** A permission request of the researcher waits in「需要你处理」. */
  awaitingInput: z.boolean(),
  answer: z.string().nullable(),
  citations: z.array(citationSchema),
  createdAt: z.number(),
  answeredAt: z.number().nullable(),
});
export type KnowledgeTurnDTO = z.infer<typeof knowledgeTurnSchema>;

const projectRef = z.object({ id: z.string(), name: z.string() });

export const knowledgeConversationSchema = z.object({
  id: z.string(),
  workspaceId: z.uuid().optional(),
  title: z.string(),
  sources: knowledgeSourcesSchema,
  permissionMode: permissionModeSchema.default(PermissionMode.Ask),
  /** `repoPath` is where the researcher works: its file paths are shown relative to it. */
  project: projectRef.extend({ repoPath: z.string(), databaseCount: z.number(), designCount: z.number() }),
  turns: z.array(knowledgeTurnSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type KnowledgeConversationDTO = z.infer<typeof knowledgeConversationSchema>;

export const knowledgeConversationSummarySchema = z.object({
  id: z.string(),
  workspaceId: z.uuid().optional(),
  title: z.string(),
  project: projectRef,
  permissionMode: permissionModeSchema.default(PermissionMode.Ask),
  turnCount: z.number(),
  latest: z.object({
    status: knowledgeTurnStatusSchema,
    model: z.string().nullable(),
    /** The answer's beginning as plain text. */
    answerExcerpt: z.string().nullable(),
    citationCount: z.number(),
    error: errorInfoSchema.nullable(),
  }),
  updatedAt: z.number(),
});
export type KnowledgeConversationSummaryDTO = z.infer<typeof knowledgeConversationSummarySchema>;

/** Opaque to clients: where the previous page ended (`<updatedAt>.<id>` of its last conversation). */
export const knowledgeCursorSchema = z.string().regex(/^\d+\.[\w-]+$/);

export const listKnowledgeQuerySchema = z.object({
  projectId: z.string().optional(),
  /** Matches questions and answers. */
  query: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(LIST_PAGE_MAX).default(LIST_PAGE_DEFAULT),
  cursor: knowledgeCursorSchema.optional(),
});
export type ListKnowledgeQuery = z.infer<typeof listKnowledgeQuerySchema>;

export const knowledgeSourceOptionsSchema = z.object({
  defaults: knowledgeSourcesSchema,
  databaseCount: z.int().nonnegative(),
  designCount: z.int().nonnegative(),
});
export type KnowledgeSourceOptions = z.infer<typeof knowledgeSourceOptionsSchema>;

export const askKnowledgeRequestSchema = z
  .strictObject({
    projectId: z.string(),
    ...codeSourceFields,
    question,
    sources: knowledgeSourcesSchema.optional(),
    permissionMode: permissionModeSchema.optional(),
    model,
  })
  .superRefine(singleCodeSource);
export type AskKnowledgeRequest = z.infer<typeof askKnowledgeRequestSchema>;

export const followUpKnowledgeRequestSchema = z.object({ id: z.string(), question, model });

/** The original behind one citation (18 §6.3). */
export const citationSourceSchema = z.discriminatedUnion('type', [
  designCitationSchema.extend({ state: designCitationStateSchema }),
  z.object({
    type: z.literal(CitationType.File),
    path: z.string(),
    startLine: z.number(),
    endLine: z.number(),
    /** Line number of `lines[0]`: a window around the cited range. */
    firstLine: z.number(),
    lines: z.array(z.string()),
    lineCount: z.number(),
    /** The cited range no longer reads as it did when the answer was given. */
    changed: z.boolean(),
  }),
  z.object({
    type: z.literal(CitationType.Database),
    connection: z.string(),
    database: dbSelectionSchema,
    sql: z.string(),
    result: dbQueryOutputSchema,
  }),
  z.object({
    type: z.literal(CitationType.Web),
    url: z.string(),
    title: z.string().nullable(),
    excerpt: z.string().nullable(),
  }),
]);
export type CitationSourceDTO = z.infer<typeof citationSourceSchema>;

export const knowledgeTaskMaterialRequestSchema = z
  .strictObject({
    id: z.string(),
    turnId: z.string(),
    from: z.number().int().nonnegative().max(KNOWLEDGE_ANSWER_MAX_CHARS),
    to: z.number().int().positive().max(KNOWLEDGE_ANSWER_MAX_CHARS),
    citations: z.array(z.number().int().min(1).max(KNOWLEDGE_MAX_CITATIONS)).max(KNOWLEDGE_MAX_CITATIONS),
  })
  .refine(({ from, to }) => to > from && to - from <= KNOWLEDGE_TASK_EXCERPT_MAX_CHARS, {
    path: ['to'],
    message: 'Select a non-empty excerpt within the character limit',
  });
export type KnowledgeTaskMaterialRequest = z.infer<typeof knowledgeTaskMaterialRequestSchema>;
