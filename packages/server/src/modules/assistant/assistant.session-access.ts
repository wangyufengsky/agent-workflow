import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  DevelopmentWorkspaceStatus,
  ErrorCode,
  GitTreeEntryType,
  type GrantSessionAccess,
  mergePiece,
  SESSION_SOURCE_CHARS,
  type SessionAccessDTO,
  type SessionScope,
  sessionScopeSchema,
  TranscriptEntryKind as T,
  type TextPiece,
} from '@aw/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { readFile, readStatus, readTree, resolveCommit } from '../git/index.ts';
import { jobFor } from './assistant.collaboration-scope.ts';
import { projectConfigSources } from './assistant.project-config.ts';
import { createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { sessionGrants as grants } from './assistant.sessions.table.ts';

export type SessionGrant = typeof grants.$inferSelect;
export const sessionDenied = () =>
  new AppError(ErrorCode.AssistantSessionScope, 'Conversation access is not authorized or its source changed');
export const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const grantScope = (row: SessionGrant) => sessionScopeSchema.parse(JSON.parse(row.scope));

function checkFile(path: string) {
  const segments = path.split('/');
  if (
    /[\\:\0\r\n]/.test(path) ||
    segments.some(
      (part) =>
        !part ||
        part.startsWith('.') ||
        /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?|secrets?|auth|opencode|passwords?|private[-_]?key|tokens?)(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|kdbx)$/i.test(
          part,
        ),
    )
  )
    throw sessionDenied();
}
async function snapshot(repo: string, commit: string, path: string) {
  checkFile(path);
  const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const item = (await readTree(repo, commit, parent)).find((f) => f.path === path);
  if (
    !item ||
    item.symlink ||
    item.type !== GitTreeEntryType.Blob ||
    item.size === null ||
    item.size > SESSION_SOURCE_CHARS * 4
  )
    throw sessionDenied();
  const file = await readFile(repo, commit, path);
  if (!('content' in file) || typeof file.content !== 'string' || file.content.length > SESSION_SOURCE_CHARS)
    throw sessionDenied();
  return file.content;
}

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
  function ownerHash(ownerId: string, projectId: string) {
    const owner = conversation(ownerId);
    const project = projects.getRecord(projectId);
    const trusted = assistant.development.trusted(projectId);
    if (!trusted && projectConfigSources(project.repoPath).length) throw sessionDenied();
    return digest([project.repoPath, trusted, owner.projectId, owner.workspaceId]);
  }
  // 仅支持明确选择的公开用户消息或回复文字。流式分片以首条序号为锚点。
  function selected(id: string, seqs: number[]) {
    if (!seqs.length) return [];
    const pieces = new Map<number, TextPiece>();
    const parts = new Map<string, number>();
    let after = 0;
    for (;;) {
      const page = assistant.transcript(id, after);
      for (const entry of page.entries) {
        if (entry.kind === T.UserMessage && seqs.includes(entry.seq))
          pieces.set(entry.seq, { text: entry.data.text, offset: 0 });
        if (entry.kind !== T.Text) continue;
        const anchor = parts.get(entry.partId) ?? entry.seq;
        parts.set(entry.partId, anchor);
        if (!seqs.includes(anchor)) continue;
        const piece = pieces.get(anchor);
        pieces.set(anchor, piece ? mergePiece(piece, entry.data) : entry.data);
      }
      if (!page.hasMore || page.lastSeq <= after) break;
      after = page.lastSeq;
    }
    return seqs.map((seq) => {
      const text = pieces.get(seq)?.text;
      if (!text || text.length > SESSION_SOURCE_CHARS) throw sessionDenied();
      return { seq, text };
    });
  }
  const find = (id: string) => db.select().from(grants).where(eq(grants.id, id)).get();
  function validate(grant: SessionGrant, ownerId: string, targetId?: string) {
    if (grant.revokedAt !== null || grant.ownerId !== ownerId || grant.repoHash !== ownerHash(ownerId, grant.projectId))
      throw sessionDenied();
    if (grant.targetId && targetId && grant.targetId !== targetId) throw sessionDenied();
    const id = grant.targetId ?? targetId;
    if (id) {
      const c = conversation(id);
      if (c.projectId !== grant.projectId || c.workspaceId !== grant.workspaceId) throw sessionDenied();
      const { history } = grantScope(grant);
      if (
        history.length &&
        (grant.sessionId !== c.opencodeSessionId || digest(selected(id, history)) !== grant.sourceHash)
      )
        throw sessionDenied();
    }
    return grant;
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
  function dto(grant: SessionGrant): SessionAccessDTO {
    const { id, projectId, targetId, ownerId, branch, commit, dirty, createdAt } = grant;
    const title = targetId ? (repo.findConversation(targetId)?.title ?? '') : '';
    const projectName = projects.getRecord(projectId).name;
    const scope = grantScope(grant);
    if (deps.settings.get('network.offline')) delete scope.costLimitUsd;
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
      available: available(id, ownerId),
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
    return { history, files };
  }
  function list(id: string, allowed?: string[]) {
    assistant.get(id);
    return db
      .select()
      .from(grants)
      .where(and(eq(grants.ownerId, id), isNull(grants.revokedAt)))
      .all()
      .flatMap((row) => {
        if (allowed && !allowed.includes(row.id)) return [];
        try {
          return [dto(row)];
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
