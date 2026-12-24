import { randomUUID } from 'node:crypto';
import { BuiltinRoleKey, PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  type AskKnowledgeRequest,
  AttachmentSource,
  type AttemptDTO,
  AttemptKind,
  type AttemptSummaryDTO,
  type CitationSourceDTO,
  CitationType,
  citationMarkers,
  type DbDescribeInput,
  type DbDescribeOutput,
  type DbQueryInput,
  type DbQueryOutput,
  DesignCitationState,
  type DesignReadEvidence,
  ErrorCode,
  KNOWLEDGE_ANSWER_EXCERPT_CHARS,
  KNOWLEDGE_QUERY_ROWS,
  KNOWLEDGE_TITLE_MAX_CHARS,
  type KnowledgeConversationDTO,
  type KnowledgeConversationSummaryDTO,
  type KnowledgeSourceOptions,
  type KnowledgeSources,
  type KnowledgeTaskMaterialRequest,
  type KnowledgeTurnDTO,
  KnowledgeTurnStatus,
  knowledgeTurnStatusOf,
  type ListKnowledgeQuery,
  PermissionMode,
  ServerEventType,
  SessionAgent,
  type SubmitAnswerInput,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { OperationExecution } from '../../core/operations/operations.ts';
import type { AttachmentsService } from '../attachments/index.ts';
import type { AttemptsService } from '../attempts/index.ts';
import type { BrowserService } from '../browser/index.ts';
import type { DatabasesService } from '../databases/index.ts';
import type { DesignsService } from '../designs/index.ts';
import { type BoundCheckoutDeps, boundCheckout, specialistLaunch } from '../git/index.ts';
import type { InboxService } from '../inbox/index.ts';
import { SessionPurpose } from '../opencode/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { readCitedFile, validateCitations } from './knowledge.citations.ts';
import { type Conversation, createKnowledgeRepo, type Turn } from './knowledge.repo.ts';
import { knowledgeTaskMaterialText, selectedAnswer } from './knowledge.task-material.ts';

type LinkSource = (conversation: Pick<KnowledgeConversationDTO, 'id' | 'title'>) => void;

export type KnowledgeServiceDeps = BoundCheckoutDeps & {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  attempts: AttemptsService;
  attachments: Pick<AttachmentsService, 'saveKnowledgeAnswer'>;
  projects: ProjectsService;
  databases: DatabasesService;
  inbox: InboxService;
  roles: Pick<RolesService, 'getByKey'>;
  settings: SettingsService;
  prompts: Prompts;
  projectDesignContext: (projectId: string) => string;
  countProjectDesigns: (projectId: string) => number;
  readDesignSection: DesignsService['readProjectSection'];
  /** What the researcher read with the browser, for its `web` citations' excerpts (29 §2.8). */
  browser: Pick<BrowserService, 'pageText'>;
};

export type TurnEnded = { conversationId: string; turnId: string };

/** Prefix of the opencode session titles of knowledge conversations (the titles show only in opencode). */
const SESSION_TITLE_PREFIX = 'Q&A';

const firstLine = (text: string) => (text.trim().split('\n')[0] ?? '').slice(0, KNOWLEDGE_TITLE_MAX_CHARS);

/** The answer's beginning as one line of plain text for the list: citation markers and Markdown marks dropped. */
function plainExcerpt(answer: string): string {
  let text = answer;
  for (const marker of citationMarkers(answer).reverse()) {
    text = text.slice(0, marker.start).trimEnd() + text.slice(marker.end);
  }
  return text
    .replace(/[`*_#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, KNOWLEDGE_ANSWER_EXCERPT_CHARS);
}

/** Knowledge Q&A (18): conversations of research attempts in the project repository, answers with checked citations. */
export function createKnowledgeService(deps: KnowledgeServiceDeps) {
  const { unit, clock, attempts, projects, databases, inbox, roles, settings, prompts } = deps;
  const repo = createKnowledgeRepo(deps.db);

  function mustFind(id: string): Conversation {
    const conversation = repo.findConversation(id);
    if (conversation === undefined) {
      throw new AppError(ErrorCode.KnowledgeConversationNotFound, `No knowledge conversation ${id}`, { id });
    }
    return conversation;
  }

  function turnOf(attempt: Pick<AttemptDTO, 'id'>): { turn: Turn; conversation: Conversation } {
    const turn = repo.findTurnByAttempt(attempt.id);
    // The registry only lets research attempts through, and every research attempt has its turn (18 §5.3).
    if (turn === undefined) throw new Error(`Research attempt ${attempt.id} has no knowledge turn`);
    return { turn, conversation: mustFind(turn.conversationId) };
  }

  const publish = (conversationId: string) =>
    unit.publish({ type: ServerEventType.KnowledgeUpdated, data: { conversationId } });

  const isResearching = (attempt: Pick<AttemptSummaryDTO, 'status'>) =>
    knowledgeTurnStatusOf(attempt.status) === KnowledgeTurnStatus.Researching;

  /** The conversation's turn still researching, if any; a conversation researches one question at a time. */
  function researchingTurn(conversationId: string): Turn | undefined {
    const turns = repo.listTurns(conversationId);
    const latest = turns.at(-1);
    return latest !== undefined && isResearching(attempts.get(latest.attemptId)) ? latest : undefined;
  }

  function assertIdle(conversation: Conversation): void {
    if (researchingTurn(conversation.id) !== undefined) {
      throw new AppError(ErrorCode.KnowledgeConversationBusy, 'The conversation is still researching', {
        conversationId: conversation.id,
      });
    }
  }

  function toTurnDto(turn: Turn, attempt: AttemptSummaryDTO): KnowledgeTurnDTO {
    const status = knowledgeTurnStatusOf(attempt.status);
    return {
      id: turn.id,
      ...(turn.codeLocation && { codeLocation: turn.codeLocation }),
      seq: turn.seq,
      question: turn.question,
      status,
      model: attempt.model,
      attempt,
      awaitingInput: status === KnowledgeTurnStatus.Researching && inbox.listOpen({ attemptId: attempt.id }).length > 0,
      answer: turn.answer,
      citations: turn.citations,
      createdAt: turn.createdAt,
      answeredAt: turn.answeredAt,
    };
  }

  function detail(id: string): KnowledgeConversationDTO {
    const conversation = mustFind(id);
    const project = projects.getRecord(conversation.projectId);
    const turns = repo.listTurns(id);
    // 旧记录没有工作区。已绑定的历史即使离线也从实际尝试还原其文件根目录。
    const first = turns[0];
    const repoPath =
      conversation.workspaceId === null
        ? project.repoPath
        : first
          ? attempts.get(first.attemptId).directory
          : deps.workspaceDirectory(project.id, conversation.workspaceId);
    const summaries = attempts.summaries(turns.map((t) => t.attemptId));
    return {
      id: conversation.id,
      title: conversation.title,
      ...(conversation.workspaceId !== null && { workspaceId: conversation.workspaceId }),
      sources: conversation.sources,
      permissionMode: conversation.permissionMode,
      project: {
        id: project.id,
        name: project.name,
        repoPath,
        databaseCount: databases.forProject(project.id).length,
        designCount: deps.countProjectDesigns(project.id),
      },
      turns: turns.map((t) => toTurnDto(t, summaryOf(summaries, t))),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  function projectNameOf(list: readonly { id: string; name: string }[], projectId: string): string {
    const project = list.find((p) => p.id === projectId);
    // project_id is a foreign key with cascade, so the project exists.
    if (project === undefined) throw new Error(`Knowledge conversation project ${projectId} is missing`);
    return project.name;
  }

  function summaryOf(summaries: ReadonlyMap<string, AttemptSummaryDTO>, turn: Turn): AttemptSummaryDTO {
    const summary = summaries.get(turn.attemptId);
    // attempt_id is a foreign key, so the attempt exists.
    if (summary === undefined) throw new Error(`Turn ${turn.id} has no attempt ${turn.attemptId}`);
    return summary;
  }

  /** Offline (D168) only intranet pages can be read: web search is denied, see `sessionPermissionRules`. */
  function webAccess(): string {
    return settings.get('network.offline')
      ? 'only pages on the intranet, opened by their full address; there is no internet and no web search'
      : 'yes';
  }

  /** What the researcher may use, in its first message (18 §5.2). */
  function describeSources(conversation: Conversation): string {
    const { sources } = conversation;
    // The type tells the researcher which SQL dialect to write (24 §4).
    const connections = databases.forProject(conversation.projectId).map((c) => `${c.name} (${c.type})`);
    const yesNo = (on: boolean) => (on ? 'yes' : 'no');
    return [
      `- Code (source files): ${yesNo(sources.code)}`,
      `- Documentation (Markdown and text files, docs directories): ${yesNo(sources.docs)}`,
      `- Project design: ${sources.design === true ? 'yes, use search_designs and read_design_section' : 'no'}`,
      `- Databases: ${sources.database ? `yes, read-only (${connections.join(', ')})` : 'no'}`,
      `- Web: ${sources.web ? webAccess() : 'no, do not use the web'}`,
    ].join('\n');
  }

  // 首轮或没有保留会话时新开会话。旧库中缺失首轮的问答已有对话行，只有新建请求才写入该行。
  async function startTurn(
    conversation: Conversation,
    question: string,
    requested: string | null | undefined,
    execution: OperationExecution | undefined,
    creation?: { linkSource: LinkSource | undefined },
  ): Promise<void> {
    const checkout = await boundCheckout(
      deps,
      conversation,
      conversation.sources.code || conversation.sources.docs ? 'project' : 'workspace',
    );
    if (checkout && !creation) assertIdle(mustFind(conversation.id));
    const role = roles.getByKey(BuiltinRoleKey.KnowledgeManager);
    // 显式传入单轮模型优先；省略时走角色模型→全局默认；前端「默认模型」传 null，未配角色模型时保持 opencode 默认。
    const model = requested === undefined ? (role.model ?? settings.get('ai.defaultModel')) : (requested ?? role.model);
    const project = projects.getRepository(conversation.projectId);
    const turns = repo.listTurns(conversation.id);
    const previous = turns.at(-1);
    checkout?.assertDirectory(previous && attempts.get(previous.attemptId).directory);
    const attemptId = randomUUID();
    const guard = specialistLaunch(
      checkout,
      execution,
      (location) => repo.recordLocation(attemptId, location),
      () => mustFind(conversation.id).permissionMode,
    );
    const restrictProjectFiles = withoutProjectFiles(conversation.sources);
    await attempts.dispatchObjectAttempt({
      purpose: SessionPurpose.Knowledge,
      previousId: previous?.attemptId,
      followUp: () => ({
        ...guard,
        id: attemptId,
        prompt: renderTemplate(prompts[PromptName.ResearchFollowUp], { question }),
        model,
        agent: SessionAgent.Researcher,
        system: role.prompt,
        web: conversation.sources.web,
        restrictProjectFiles,
      }),
      first: () => ({
        ...guard,
        id: attemptId,
        kind: AttemptKind.Research,
        agent: SessionAgent.Researcher,
        taskId: null,
        projectId: project.id,
        nodeId: null,
        roleId: role.id,
        directory: checkout?.directory ?? project.repoPath,
        title: `${SESSION_TITLE_PREFIX} · ${conversation.title}`,
        model,
        system: role.prompt,
        prompt:
          renderTemplate(prompts[PromptName.StartResearch], {
            projectName: project.name,
            question,
            sources: describeSources(conversation),
          }) +
          (previous === undefined && conversation.sources.design === true ? deps.projectDesignContext(project.id) : ''),
        web: conversation.sources.web,
        restrictProjectFiles,
      }),
      onInsert: () => {
        const now = clock.now();
        if (creation) repo.insertConversation(conversation);
        repo.insertTurn({
          id: randomUUID(),
          conversationId: conversation.id,
          seq: turns.length + 1,
          question,
          attemptId,
          createdAt: now,
        });
        repo.touchConversation(conversation.id, now);
        publish(conversation.id);
        creation?.linkSource?.(conversation);
      },
    });
  }

  function defaultSources(databaseCount: number): KnowledgeSources {
    return { code: true, docs: true, database: databaseCount > 0, design: true, web: false };
  }

  function assertDatabaseSelectable(databaseCount: number, sources: KnowledgeSources): void {
    if (sources.database && databaseCount === 0) {
      throw new AppError(ErrorCode.ValidationFailed, 'The project has no linked database', {
        issues: [{ path: ['sources', 'database'], message: 'the project has no linked database' }],
      });
    }
  }

  function withoutProjectFiles(sources: KnowledgeSources): boolean {
    return !sources.code && !sources.docs;
  }

  async function designReads(conversationId: string): Promise<DesignReadEvidence[]> {
    const reads: DesignReadEvidence[] = [];
    for (const { attemptId } of repo.listTurns(conversationId)) {
      for await (const read of attempts.designReads(attemptId)) reads.push(read);
    }
    return reads;
  }

  /** Whether the question may use the web: then the researcher may also browse websites (29 §2.8). */
  function webAllowed(attempt: AttemptDTO): boolean {
    return turnOf(attempt).conversation.sources.web;
  }

  /** The research attempt's project, for the database tools; none when databases are not a source (18 §5.4). */
  function databaseProject(attempt: AttemptDTO): string | undefined {
    const { conversation } = turnOf(attempt);
    return conversation.sources.database ? conversation.projectId : undefined;
  }

  function requireDatabaseProject(attempt: AttemptDTO, connection: string): string {
    const projectId = databaseProject(attempt);
    if (projectId === undefined) {
      throw new AppError(ErrorCode.DbConnectionNotFound, 'Databases are not a source of this question', { connection });
    }
    return projectId;
  }

  const turnEndedListeners = new Set<(ended: TurnEnded) => void>();

  // Each end of a turn, and a permission request waiting or answered, changes what the conversation shows.
  attempts.onSignal(({ type, attempt }) => {
    if (attempt.kind !== AttemptKind.Research) return;
    const { turn, conversation } = turnOf(attempt);
    publish(conversation.id);
    if (type !== 'ended') return;
    repo.touchConversation(conversation.id, clock.now());
    for (const listener of turnEndedListeners) listener({ conversationId: conversation.id, turnId: turn.id });
  });

  return {
    webAllowed,
    get: detail,

    /** Each turn that ended, in any way (answered, stopped, failed); the app assistant relays the outcome (18 §4a). */
    onTurnEnded(listener: (ended: TurnEnded) => void): void {
      turnEndedListeners.add(listener);
    },

    /** A page of conversations, most recently updated first (18 §4). */
    list({ projectId, query, limit, cursor }: ListKnowledgeQuery): {
      items: KnowledgeConversationSummaryDTO[];
      nextCursor: string | null;
    } {
      const at = cursor === undefined ? -1 : cursor.indexOf('.');
      const after =
        cursor === undefined ? undefined : { updatedAt: Number(cursor.slice(0, at)), id: cursor.slice(at + 1) };
      const rows = repo.page({ projectId, query }, after, limit + 1);
      const page = rows.slice(0, limit);
      const turns = repo.listTurnsOf(page.map((c) => c.id));
      const latestTurns = new Map(turns.map((t) => [t.conversationId, t]));
      const summaries = attempts.summaries([...latestTurns.values()].map((t) => t.attemptId));
      const projectList = projects.list();
      const items = page.map((conversation): KnowledgeConversationSummaryDTO => {
        const latest = latestTurns.get(conversation.id);
        const summary = {
          id: conversation.id,
          title: conversation.title,
          ...(conversation.workspaceId !== null && { workspaceId: conversation.workspaceId }),
          permissionMode: conversation.permissionMode,
          project: { id: conversation.projectId, name: projectNameOf(projectList, conversation.projectId) },
          turnCount: turns.filter((t) => t.conversationId === conversation.id).length,
          updatedAt: conversation.updatedAt,
        };
        // 旧库可能已保存问答却没有首轮。保留原位置与标题，用户可在原问答中重新发问。
        if (latest === undefined) {
          return {
            ...summary,
            latest: {
              status: KnowledgeTurnStatus.Failed,
              model: null,
              answerExcerpt: null,
              citationCount: 0,
              error: { code: ErrorCode.KnowledgeNotStarted, message: 'The first research turn did not start' },
            },
          };
        }
        const attempt = summaryOf(summaries, latest);
        return {
          ...summary,
          latest: {
            status: knowledgeTurnStatusOf(attempt.status),
            model: attempt.model,
            answerExcerpt: latest.answer === null ? null : plainExcerpt(latest.answer),
            citationCount: latest.citations.length,
            error: attempt.error,
          },
        };
      });
      const last = page.at(-1);
      return { items, nextCursor: rows.length > limit && last !== undefined ? `${last.updatedAt}.${last.id}` : null };
    },

    sourceOptions(projectId: string): KnowledgeSourceOptions {
      projects.getRecord(projectId);
      const databaseCount = databases.forProject(projectId).length;
      return {
        defaults: defaultSources(databaseCount),
        databaseCount,
        designCount: deps.countProjectDesigns(projectId),
      };
    },

    /** A new conversation and its first question (`knowledge.ask`). */
    async ask(
      {
        projectId,
        workspaceId,
        question,
        sources: requestedSources,
        model,
        permissionMode = PermissionMode.Ask,
      }: AskKnowledgeRequest,
      linkSource?: LinkSource,
      execution?: OperationExecution,
    ): Promise<KnowledgeConversationDTO> {
      projects.getRecord(projectId);
      const databaseCount = databases.forProject(projectId).length;
      const sources =
        requestedSources === undefined
          ? defaultSources(databaseCount)
          : { ...requestedSources, design: requestedSources.design === true };
      assertDatabaseSelectable(databaseCount, sources);
      attempts.requireReady();
      const now = clock.now();
      const conversation: Conversation = {
        id: randomUUID(),
        projectId,
        workspaceId: workspaceId ?? null,
        title: firstLine(question),
        sources,
        permissionMode,
        createdAt: now,
        updatedAt: now,
      };
      await startTurn(conversation, question, model, execution, { linkSource });
      return detail(conversation.id);
    },

    setPermissionMode(id: string, permissionMode: PermissionMode): KnowledgeConversationDTO {
      mustFind(id);
      unit.transact(() => {
        repo.setPermissionMode(id, permissionMode, clock.now());
        publish(id);
      });
      return detail(id);
    },

    /** The next question of a conversation whose previous one finished (`knowledge.followUp`). */
    async followUp(
      id: string,
      question: string,
      model?: string | null,
      execution?: OperationExecution,
    ): Promise<KnowledgeConversationDTO> {
      const conversation = mustFind(id);
      assertIdle(conversation);
      attempts.requireReady();
      await startTurn(conversation, question, model, execution);
      return detail(id);
    },

    /** Stops the question being researched; the attempt's state machine rejects a turn that already ended. */
    async stop(id: string): Promise<KnowledgeConversationDTO> {
      const latest = repo.listTurns(mustFind(id).id).at(-1);
      if (latest === undefined)
        throw new AppError(ErrorCode.KnowledgeNotStarted, `Knowledge conversation ${id} has no turn`);
      await attempts.abort(latest.attemptId);
      return detail(id);
    },

    /** Deletes a conversation with its turns, attempts and transcripts (18 §3). */
    delete(id: string): void {
      const conversation = mustFind(id);
      assertIdle(conversation);
      const attemptIds = repo.listTurns(id).map((t) => t.attemptId);
      unit.transact(() => {
        repo.deleteConversation(id);
        attempts.delete(attemptIds);
        publish(id);
      });
    },

    /** Deleting a project (by the tasks module, 10 §5): none of its conversations may be researching. */
    assertProjectIdle(projectId: string): void {
      for (const id of repo.listConversationIds(projectId)) assertIdle(mustFind(id));
    },

    /** Within the project deletion's transaction: the conversations go with the project, their attempts here. */
    deleteByProject(projectId: string): void {
      const ids = repo.listConversationIds(projectId);
      const attemptIds = repo.listTurnsOf(ids).map((t) => t.attemptId);
      for (const id of ids) repo.deleteConversation(id);
      attempts.delete(attemptIds);
    },

    snapshotTaskMaterial({ id, turnId, from, to, citations }: KnowledgeTaskMaterialRequest) {
      const conversation = mustFind(id);
      const turn = repo.findTurn(turnId);
      if (turn === undefined || turn.conversationId !== id || turn.answer === null || turn.answeredAt === null) {
        throw new AppError(ErrorCode.NotFound, 'Verified knowledge answer not found', { id, turnId });
      }
      const selected = new Set(citations);
      const excerpt = selectedAnswer(turn.answer, from, to, selected);
      if (to > turn.answer.length || excerpt === '') {
        throw new AppError(ErrorCode.ValidationFailed, 'Select a non-empty part of the saved answer');
      }
      const sources = [...selected]
        .sort((a, b) => a - b)
        .map((index) => {
          const citation = turn.citations[index - 1];
          if (citation === undefined)
            throw new AppError(ErrorCode.KnowledgeCitationNotFound, 'Citation is not in the saved answer', {
              turnId,
              index,
            });
          return { index, citation };
        });
      const { answeredAt } = turn;
      return deps.attachments.saveKnowledgeAnswer(
        `知识问答-${turn.seq}.txt`,
        {
          kind: AttachmentSource.KnowledgeAnswer,
          projectId: conversation.projectId,
          conversationId: id,
          turnId,
          answeredAt,
          readAt: clock.now(),
        },
        knowledgeTaskMaterialText({
          conversationId: id,
          turnId,
          question: turn.question,
          answeredAt,
          excerpt,
          citations: sources,
        }),
      );
    },

    /** The original behind one citation (`knowledge.citation`, 18 §6.3). */
    async citation(turnId: string, index: number): Promise<CitationSourceDTO> {
      const turn = repo.findTurn(turnId);
      const citation = turn?.citations[index - 1];
      if (turn === undefined || citation === undefined) {
        throw new AppError(ErrorCode.KnowledgeCitationNotFound, `No citation ${index} in turn ${turnId}`, {
          turnId,
          index,
        });
      }
      const conversation = mustFind(turn.conversationId);
      const { projectId } = conversation;
      switch (citation.type) {
        case CitationType.Design: {
          const { designId, sectionId, contentVersion } = citation;
          try {
            const latest = deps.readDesignSection(projectId, { designId, sectionId });
            return {
              ...citation,
              state:
                latest.contentVersion === contentVersion ? DesignCitationState.Current : DesignCitationState.Updated,
            };
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== ErrorCode.NotFound) throw error;
            return { ...citation, state: DesignCitationState.Deleted };
          }
        }
        case CitationType.File: {
          const checkout = await boundCheckout(deps, conversation);
          checkout?.assertDirectory(attempts.get(turn.attemptId).directory);
          const source = await readCitedFile(
            checkout?.directory ?? projects.getRepository(projectId).repoPath,
            citation,
          );
          checkout?.assertDirectory();
          return source;
        }
        case CitationType.Database:
          return {
            ...citation,
            result: await databases.query(
              projectId,
              citation.connection,
              citation.sql,
              KNOWLEDGE_QUERY_ROWS,
              citation.database,
            ),
          };
        case CitationType.Web:
          return citation;
      }
    },

    /** `submit_answer` (18 §5.3): the citations are checked, then the answer is stored and the attempt finishes. */
    async submitAnswer(attempt: AttemptDTO, input: SubmitAnswerInput): Promise<void> {
      const { turn, conversation } = turnOf(attempt);
      const project = projects.getRepository(conversation.projectId);
      const hasDesignCitations =
        conversation.sources.design === true && input.citations.some(({ type }) => type === CitationType.Design);
      const evidence = hasDesignCitations ? await designReads(conversation.id) : [];
      const checkout = input.citations.some(({ type }) => type === CitationType.File)
        ? await boundCheckout(deps, conversation)
        : undefined;
      checkout?.assertDirectory(attempt.directory);
      const citations = await validateCitations(input, {
        projectId: project.id,
        designReads: evidence,
        repoPath: checkout?.directory ?? project.repoPath,
        sources: conversation.sources,
        connections: new Map(databases.forProject(project.id).map((c) => [c.name, c.type])),
        pageText: (url) => deps.browser.pageText(attempt.id, url),
      });
      checkout?.assertDirectory();
      unit.transact(() => {
        repo.setAnswer(turn.id, { answer: input.answer, citations, answeredAt: clock.now() });
        attempts.markSubmitted(attempt.id);
      });
    },

    assertProjectFilesAllowed(attempt: AttemptDTO): void {
      const { conversation } = turnOf(attempt);
      if (
        conversation.workspaceId !== null &&
        deps.workspaceDirectory(conversation.projectId, conversation.workspaceId) !== attempt.directory
      )
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The research checkout changed');
      if (withoutProjectFiles(conversation.sources))
        throw new AppError(ErrorCode.McpToolNotAllowed, 'Code and documentation are not sources of this question');
    },
    recordDesignRead(attempt: AttemptDTO, evidence: DesignReadEvidence): void {
      attempts.recordDesignRead(attempt.id, evidence);
    },
    designProject(attempt: AttemptDTO): string {
      const { conversation } = turnOf(attempt);
      if (conversation.sources.design !== true)
        throw new AppError(ErrorCode.McpToolNotAllowed, 'Project design is not a source of this question');
      return conversation.projectId;
    },
    /** `db_list_connections` for a research attempt (18 §5.4). */
    dbConnections(attempt: AttemptDTO) {
      const projectId = databaseProject(attempt);
      const connections = projectId === undefined ? [] : databases.forProject(projectId);
      return { connections: connections.map((c) => ({ name: c.name, type: c.type, database: c.database })) };
    },
    dbDescribe(attempt: AttemptDTO, { connection, ...input }: DbDescribeInput): Promise<DbDescribeOutput> {
      return databases.describe(requireDatabaseProject(attempt, connection), connection, input);
    },
    dbQuery(attempt: AttemptDTO, { connection, sql, limit, database }: DbQueryInput): Promise<DbQueryOutput> {
      return databases.query(requireDatabaseProject(attempt, connection), connection, sql, limit, database);
    },
  };
}
export type KnowledgeService = ReturnType<typeof createKnowledgeService>;
