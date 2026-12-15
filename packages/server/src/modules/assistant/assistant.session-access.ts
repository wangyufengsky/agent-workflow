import { createHash, randomUUID } from 'node:crypto';
import {
  DevelopmentWorkspaceStatus,
  type GrantSessionAccess,
  mergePiece,
  SESSION_SOURCE_CHARS,
  type SessionAccessDTO,
  type SessionScope,
  sessionScopeSchema,
  TranscriptEntryKind as T,
  type TextPiece,
} from '@aw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { readStatus, resolveCommit } from '../git/index.ts';
import { projectsTable as projectRows } from '../projects/index.ts';
import { assistantDelegationsTable as jobs } from './assistant.collaboration.table.ts';
import { jobFor } from './assistant.collaboration-scope.ts';
import { developmentTrustTable as trust } from './assistant.development.table.ts';
import { projectConfigSources } from './assistant.project-config.ts';
import { type Conversation, createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { sessionGrants as grants } from './assistant.sessions.table.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

export type SessionGrant = typeof grants.$inferSelect;

import { sessionDenied, snapshot, validateDirectories } from './assistant.session-files.ts';

export { sessionDenied } from './assistant.session-files.ts';
export const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const grantScope = (row: SessionGrant) => sessionScopeSchema.parse(JSON.parse(row.scope));

export function createSessionAccess(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'projects' | 'clock' | 'settings'>,
  assistant: AssistantService,
) {
  const { db, clock, projects } = deps;
  const repo = createAssistantRepo(db);
  function conversation(id: string) {
    const c = repo.findConversation(id);
    if (!c || c.archived || jobFor(db, id)) throw sessionDenied();
    if (c.workspaceId && assistant.workspaceOf(id).status !== DevelopmentWorkspaceStatus.Ready) throw sessionDenied();
    return c;
  }
  function fingerprint(owner: Conversation, path: string, trusted: boolean) {
    if (!trusted && projectConfigSources(path).length) throw sessionDenied();
    return digest([path, trusted, owner.projectId, owner.workspaceId]);
  }
  function ownerHash(ownerId: string, projectId: string) {
    return fingerprint(
      conversation(ownerId),
      projects.getRecord(projectId).repoPath,
      assistant.development.trusted(projectId),
    );
  }
  // 仅支持明确选择的公开用户消息或回复文字。流式分片以首条序号为锚点。
  function readPieces(source: Conversation, seqs: ReadonlySet<number>) {
    const pieces = new Map<number, TextPiece>();
    const parts = new Map<string, number>();
    for (const entries of assistant.transcriptPages(source)) {
      for (const entry of entries) {
        if (entry.kind === T.UserMessage && seqs.has(entry.seq))
          pieces.set(entry.seq, { text: entry.data.text, offset: 0 });
        if (entry.kind !== T.Text) continue;
        const anchor = parts.get(entry.partId) ?? entry.seq;
        parts.set(entry.partId, anchor);
        if (!seqs.has(anchor)) continue;
        const piece = pieces.get(anchor);
        pieces.set(anchor, piece ? mergePiece(piece, entry.data) : entry.data);
      }
    }
    return pieces;
  }
  function pick(pieces: ReadonlyMap<number, TextPiece>, seqs: number[]) {
    return seqs.map((seq) => {
      const text = pieces.get(seq)?.text;
      if (!text || text.length > SESSION_SOURCE_CHARS) throw sessionDenied();
      return { seq, text };
    });
  }
  function selected(id: string, seqs: number[]) {
    return seqs.length ? pick(readPieces(conversation(id), new Set(seqs)), seqs) : [];
  }
  const find = (id: string) => db.select().from(grants).where(eq(grants.id, id)).get();
  function validate(
    grant: SessionGrant,
    ownerId: string,
    targetId?: string,
    source = { conversation, ownerHash, selected },
  ) {
    if (
      grant.revokedAt !== null ||
      grant.ownerId !== ownerId ||
      grant.repoHash !== source.ownerHash(ownerId, grant.projectId)
    )
      throw sessionDenied();
    if (grant.targetId && targetId && grant.targetId !== targetId) throw sessionDenied();
    const id = grant.targetId ?? targetId;
    if (id) {
      const c = source.conversation(id);
      if (c.projectId !== grant.projectId || c.workspaceId !== grant.workspaceId) throw sessionDenied();
      const { history } = grantScope(grant);
      if (
        history.length &&
        (grant.sessionId !== c.opencodeSessionId || digest(source.selected(id, history)) !== grant.sourceHash)
      )
        throw sessionDenied();
    }
    return grant;
  }
  // 映射只属于这次列表读取，不传给派发、单条读取或后续请求。
  function page(rows: SessionGrant[], parties: string[] = []) {
    const ids = new Set([...parties, ...rows.flatMap((g) => [g.ownerId, ...(g.targetId ? [g.targetId] : [])])]);
    const people = new Map(
      db
        .select({ chat: chats, child: jobs.childId })
        .from(chats)
        .leftJoin(jobs, eq(chats.id, jobs.childId))
        .where(inArray(chats.id, [...ids]))
        .all()
        .map((row) => [row.chat.id, row]),
    );
    const projectIds = new Set([
      ...rows.map((g) => g.projectId),
      ...Array.from(people.values()).flatMap(({ chat }) => (chat.projectId ? [chat.projectId] : [])),
    ]);
    const sources = db
      .select({ id: projectRows.id, name: projectRows.name, path: projectRows.repoPath, trust: trust.repoPath })
      .from(projectRows)
      .leftJoin(trust, eq(projectRows.id, trust.projectId))
      .where(inArray(projectRows.id, [...projectIds]))
      .all();
    const byProject = new Map(sources.map((p) => [p.id, p]));
    const workspaces = [
      ...new Set(Array.from(people.values()).flatMap(({ chat }) => (chat.workspaceId ? [chat.workspaceId] : []))),
    ];
    const ready = assistant.development.readyWorkspaceProjects(workspaces, new Map(sources.map((p) => [p.id, p.path])));
    const wanted = new Map<string, Set<number>>();
    for (const g of rows) {
      if (g.targetId === null || g.revokedAt !== null) continue;
      const items = wanted.get(g.targetId) ?? new Set<number>();
      for (const seq of grantScope(g).history) items.add(seq);
      wanted.set(g.targetId, items);
    }
    const history = new Map<string, Map<number, TextPiece>>();
    const fingerprints = new Map<string, string>();
    const lookup = {
      conversation(id: string) {
        const person = people.get(id);
        if (!person || person.child || person.chat.archived) throw sessionDenied();
        const c = person.chat;
        if (c.workspaceId && ready.get(c.workspaceId) !== c.projectId) throw sessionDenied();
        return c;
      },
      ownerHash(id: string, projectId: string) {
        const key = JSON.stringify([id, projectId]);
        const cached = fingerprints.get(key);
        if (cached) return cached;
        const p = byProject.get(projectId);
        if (!p) throw sessionDenied();
        const hash = fingerprint(lookup.conversation(id), p.path, p.trust === p.path);
        fingerprints.set(key, hash);
        return hash;
      },
      selected(id: string, seqs: number[]) {
        const pieces = history.get(id) ?? readPieces(lookup.conversation(id), wanted.get(id) ?? new Set());
        history.set(id, pieces);
        return pick(pieces, seqs);
      },
    };
    return {
      people,
      byProject,
      available(grant: SessionGrant, ownerId: string, targetId?: string) {
        try {
          validate(grant, ownerId, targetId, lookup);
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  function requireGrant(grantId: string, ownerId: string, targetId?: string) {
    const grant = find(grantId);
    if (!grant) throw sessionDenied();
    return validate(grant, ownerId, targetId);
  }
  function available(grantId: string, ownerId: string, targetId?: string) {
    try {
      requireGrant(grantId, ownerId, targetId);
      return true;
    } catch {
      return false;
    }
  }
  function dto(
    grant: SessionGrant,
    batch = page([grant]),
    offline = deps.settings.get('network.offline'),
  ): SessionAccessDTO {
    const { id, projectId, targetId, ownerId, branch, commit, dirty, createdAt } = grant;
    const title = targetId ? (batch.people.get(targetId)?.chat.title ?? '') : '';
    const projectName = batch.byProject.get(projectId)?.name;
    if (projectName === undefined) throw sessionDenied();
    const scope = grantScope(grant);
    if (offline) delete scope.costLimitUsd;
    return {
      id,
      ownerId,
      projectId,
      projectName,
      targetId,
      title,
      branch,
      commit,
      dirty,
      createdAt,
      available: batch.available(grant, ownerId),
      ...scope,
    };
  }
  async function prepare(input: GrantSessionAccess) {
    const { id: ownerId, projectId, targetId } = input;
    const owner = conversation(ownerId);
    const target = targetId ? conversation(targetId) : undefined;
    if (targetId === owner.id || (target && target.projectId !== projectId)) throw sessionDenied();
    const repoHash = ownerHash(ownerId, projectId);
    const project = projects.getRecord(projectId);
    const scope: SessionScope = {
      displayName: input.displayName,
      costLimitUsd: input.costLimitUsd,
      relayGrantIds: [...new Set(input.relayGrantIds)],
      paths: [...new Set(input.paths)],
      returnPaths: [...new Set(input.returnPaths)],
      directories: [...new Set(input.directories)],
      returnDirectories: [...new Set(input.returnDirectories)],
      history: [...new Set(input.history)],
      returnHistory: [...new Set(input.returnHistory)],
    };
    if (
      scope.returnPaths.some((p) => !scope.paths.includes(p)) ||
      scope.returnHistory.some((s) => !scope.history.includes(s)) ||
      (scope.history.length && !target?.opencodeSessionId)
    )
      throw sessionDenied();
    for (const permission of scope.relayGrantIds ?? []) {
      if (!target) throw sessionDenied();
      requireGrant(permission, target.id);
    }
    const branch = project.defaultBranch;
    const repoPath = project.repoPath;
    const sourceHash = digest(target ? selected(target.id, scope.history) : []);
    let commit: string, dirty: boolean;
    try {
      commit = await resolveCommit(repoPath, input.commit ?? 'refs/heads/' + branch);
      dirty = !(await readStatus(repoPath, { readOnly: true, includeUntracked: true })).clean;
      await validateDirectories(repoPath, commit, scope);
      for (const path of scope.paths) await snapshot(repoPath, commit, path);
    } catch {
      throw sessionDenied();
    }
    const row: SessionGrant = {
      id: randomUUID(),
      ownerId,
      projectId,
      targetId: targetId ?? null,
      branch,
      commit,
      dirty,
      repoHash,
      sessionId: target?.opencodeSessionId ?? null,
      workspaceId: target?.workspaceId ?? null,
      scope: JSON.stringify(scope),
      sourceHash,
      createdAt: clock.now(),
      revokedAt: null,
    };
    return validate(row, ownerId);
  }
  async function evidence(grant: SessionGrant) {
    // 单次执行可以自由组织结论，因此只把同时获准读取和带回的材料交给该模型。
    const scope = grantScope(grant);
    const repoPath = projects.getRecord(grant.projectId).repoPath;
    const history = grant.targetId ? selected(grant.targetId, scope.returnHistory) : [];
    const files = [];
    for (const path of scope.returnPaths) files.push({ path, text: await snapshot(repoPath, grant.commit, path) });
    requireGrant(grant.id, grant.ownerId);
    return { history, files, ...(scope.returnDirectories?.length && { directories: scope.returnDirectories }) };
  }
  function list(id: string, allowed?: string[]) {
    assistant.get(id);
    const rows = db
      .select()
      .from(grants)
      .where(and(eq(grants.ownerId, id), isNull(grants.revokedAt)))
      .all()
      .filter((row) => !allowed || allowed.includes(row.id));
    const batch = page(rows);
    const offline = deps.settings.get('network.offline');
    return rows.flatMap((row) => {
      try {
        return [dto(row, batch, offline)];
      } catch {
        return [];
      }
    });
  }
  return {
    conversation,
    ownerHash,
    requireGrant,
    available,
    find,
    page,
    prepare,
    evidence,
    list,
    save(row: SessionGrant) {
      validate(row, row.ownerId);
      // 准备材料期间，目标会话可能已经撤销获准的转问。
      for (const next of grantScope(row).relayGrantIds ?? []) {
        if (!row.targetId) throw sessionDenied();
        requireGrant(next, row.targetId);
      }
      db.insert(grants).values(row).run();
      return dto(row);
    },
    revoke(ownerId: string, grantId: string) {
      const row = db
        .update(grants)
        .set({ revokedAt: clock.now() })
        .where(and(eq(grants.id, grantId), eq(grants.ownerId, ownerId)))
        .returning()
        .get();
      if (!row) throw sessionDenied();
    },
  };
}
