import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  ASSISTANT_RECOVERY_ENTRIES,
  type AssistantConversationDTO,
  type AssistantHistoryState,
  AssistantTurnStatus,
  type AssistantWorkspaceDTO,
  AttachmentOwnerKind,
  ErrorCode,
  type ForkAssistantMessage,
  type HistoryPreview,
  type HistorySelection,
  MCP_ASSISTANT_TOOL_PREFIX,
  type OpenDevelopmentConversation,
  PermissionMode,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { AttachmentsService } from '../attachments/index.ts';
import type { TranscriptStore } from '../attempts/index.ts';
import { type RepoLocks, readStatus } from '../git/index.ts';
import type { OpencodeClient } from '../opencode/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import {
  combineEdits,
  conflict,
  dirtyState,
  type Edit,
  editDiff,
  editPath,
  indexOfFile,
  replaceVersion,
  same,
  versionAt,
} from './assistant.edits.ts';
import { createHistoryRepo } from './assistant.history.repo.ts';
import { visibleAssistantMessages } from './assistant.recovery-context.ts';
import type { AssistantRepo, Conversation } from './assistant.repo.ts';

type Turn = { id: number };
type Live = { busy: boolean; sending: boolean; deleting: boolean; stopping: boolean; turn: Turn | null };
type Event = { sessionId: string; directory: string; phase: 'before' | 'after'; callId: string; paths: string[] };
type Before = { files: Edit[]; dirty?: Map<string, string> };
type Deps = {
  userInputs(id: string): string[];
  writes: import('./assistant.writes.ts').WorkspaceWrites;
  db: Db;
  unit: UnitOfWork;
  opencode: OpencodeClient;
  clock: Clock;
  attachments: AttachmentsService;
  transcripts: TranscriptStore<{ id: string }>;
  repo: AssistantRepo;
  get(id: string): Conversation;
  publish(id: string): AssistantConversationDTO;
  workspaceOf(id: string): AssistantWorkspaceDTO;
  liveOf(id: string): Live;
  sessions: Map<string, string>;
  createWorkspace(
    input: Pick<OpenDevelopmentConversation, 'projectId' | 'kind' | 'ref'>,
  ): Promise<AssistantWorkspaceDTO>;
  runDirectory(id: string): string;
  filesDir(id: string): string;
  locks: RepoLocks;
  projects: ProjectsService;
};

function baseline(directory: string) {
  return readStatus(directory, { readOnly: true }).then(({ branch, commit }) => JSON.stringify([branch, commit]));
}

export function createAssistantHistory(deps: Deps) {
  const { db, unit, repo, clock, opencode, get, publish, transcripts, workspaceOf, runDirectory, liveOf } = deps;
  const store = createHistoryRepo(db);
  const calls = new WeakMap<Turn, Map<string, Before>>();

  function userInputs(id: string) {
    return [...deps.userInputs(id), ...store.copied(id)];
  }
  async function copies(id: string, sessionId: string, original: string) {
    const directory = runDirectory(id);
    const [past, current] = await Promise.all(
      [original, sessionId].map((sessionId) => opencode.sessionMessages({ directory, sessionId })),
    );
    const authorized = new Set(userInputs(id));
    const body = (m: import('@aw/shared/context').Messages[number]) =>
      m.parts.flatMap((p) => (p.type === 'text' && !p.ignored && !p.synthetic ? [p.text] : []));
    return (current ?? []).flatMap((m, i) => {
      const source = past?.[i];
      if (
        !source ||
        source.info.role !== 'user' ||
        m.info.role !== 'user' ||
        m.info.sessionID !== sessionId ||
        source.info.sessionID !== original ||
        !authorized.has(source.info.id) ||
        !body(m).length
      )
        return [];
      return JSON.stringify(body(m)) === JSON.stringify(body(source)) ? [m.info.id] : [];
    });
  }

  function idle(id: string) {
    const live = liveOf(id);
    if (live.busy || live.sending || live.deleting || live.stopping)
      throw new AppError(ErrorCode.AssistantBusy, 'Conversation is busy', { id });
    return live;
  }

  function timeline(id: string) {
    const rows = store.turns(id);
    const restored = store.restores(id);
    const pending = restored.find((row) => row.closedAt === null);
    const undone = restored.filter((row) => row.direction === 'redo' || row.pendingPath === null);
    const active = rows.filter(
      (row) => !undone.some((range) => row.turnId >= range.firstTurn && row.turnId <= range.lastTurn),
    );
    return { rows, active, pending, undone };
  }

  function state(id: string): AssistantHistoryState {
    get(id);
    const branch = store.parent(id);
    const { rows, active, pending, undone } = timeline(id);
    return {
      parent: branch
        ? {
            parentId: branch.parentId,
            cutoffSeq: branch.cutoffSeq,
            available: repo.findConversation(branch.parentId) !== undefined,
          }
        : null,
      turns: active
        .filter((row) => row.status === AssistantTurnStatus.Completed)
        .map(({ startSeq, turnId, changed }) => ({ startSeq, turnId, changed })),
      undone: undone.map((range) => {
        const first = rows.find((row) => row.turnId === range.firstTurn);
        if (!first) throw new Error('Missing undo boundary');
        return { from: first.startSeq, to: range.endSeq };
      }),
      redoTurn: pending && pending.pendingPath === null ? pending.firstTurn : null,
      interrupted:
        pending?.pendingPath != null
          ? { turnId: pending.firstTurn, direction: pending.direction, path: pending.pendingPath }
          : null,
    };
  }

  function effective(source: Conversation) {
    const undone = source.workspaceId ? state(source.id).undone : [];
    return (seq: number) => !undone.some(({ from, to }) => seq >= from && seq <= to);
  }

  async function start(id: string, turnId: number, sessionId: string) {
    const c = get(id);
    if (!c.workspaceId) return;
    const entry = transcripts.tail(c, 1)[0];
    if (!entry || entry.kind !== TranscriptEntryKind.UserMessage)
      throw new Error('Missing user message for development turn');
    const snapshot = await baseline(workspaceOf(id).directory);
    if (get(id).opencodeSessionId !== sessionId) throw conflict([]);
    unit.transact(() => {
      store.close(id, clock.now());
      store.start(turnId, sessionId, entry.seq, snapshot);
    });
  }

  async function edit(id: string, event: Event) {
    const { turn } = liveOf(id);
    const { directory, callId, paths } = event;
    if (!turn || get(id).opencodeSessionId !== event.sessionId || workspaceOf(id).directory !== directory)
      throw conflict(paths);
    if (event.phase === 'before') {
      const pending = calls.get(turn) ?? new Map<string, Before>();
      calls.set(turn, pending);
      const files: Edit[] = [];
      for (const name of new Set(paths)) {
        const path = editPath(directory, name);
        if (!path) continue;
        const before = versionAt(directory, path);
        files.push({ path, before, after: before, index: await indexOfFile(directory, path) });
      }
      pending.set(callId, files.length ? { files } : { files, dirty: await dirtyState(directory) });
      return;
    }
    const pending = calls.get(turn);
    const previous = pending?.get(callId);
    if (!previous) throw new Error('Missing edit boundary');
    pending?.delete(callId);
    const dirty = previous.dirty ? await dirtyState(directory) : undefined;
    const current = store.changes(turn.id);
    const conflicts = new Set(current.conflicts);
    if (previous.dirty && dirty) {
      for (const path of new Set([...previous.dirty.keys(), ...dirty.keys()])) {
        if (previous.dirty.get(path) !== dirty.get(path)) conflicts.add(path);
      }
    }
    const changes = [...current.files];
    for (const file of previous.files) {
      if (!editPath(directory, file.path)) {
        conflicts.add(file.path);
        continue;
      }
      const after = versionAt(directory, file.path);
      if (!same(file.before, after)) changes.push({ ...file, after });
    }
    store.save(turn.id, combineEdits(changes, conflicts), conflicts);
  }

  async function diff(id: string) {
    get(id);
    const latest = timeline(id).active.at(-1);
    return latest
      ? { turnId: latest.turnId, files: await editDiff(store.changes(latest.turnId).files) }
      : { turnId: null, files: [] };
  }

  async function fork({ id, seq, isolatedRef, title }: ForkAssistantMessage) {
    const source = prepare(id);
    const live = idle(id);
    const include = effective(source);
    if (!include(seq)) throw conflict([]);
    live.sending = true;
    try {
      const entries: TranscriptEntry[] = [];
      for await (const entry of transcripts.snapshot(source)) {
        if (entry.seq > seq) break;
        if (include(entry.seq)) entries.push(entry);
      }
      const last = entries.at(-1);
      if (
        !last ||
        last.seq !== seq ||
        (last.kind !== TranscriptEntryKind.UserMessage && last.kind !== TranscriptEntryKind.Text)
      )
        throw new AppError(ErrorCode.ValidationFailed, 'Select a completed message');
      const childId = randomUUID();
      const now = clock.now();
      let workspaceId = source.workspaceId;
      let session: string | null = null;
      if (isolatedRef) {
        if (!workspaceId || !source.projectId)
          throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'A project is required');
        workspaceId = (await deps.createWorkspace({ projectId: source.projectId, kind: 'isolated', ref: isolatedRef }))
          .id;
      } else if (workspaceId && source.opencodeSessionId) {
        // 原生 fork 是开区间。只在能精确定位到该条消息最后一段时交付原生工具历史。
        const directory = runDirectory(id);
        const sessionId = source.opencodeSessionId;
        const messages = await opencode.sessionMessages({ sessionId, directory });
        const target =
          last.kind === TranscriptEntryKind.Text
            ? messages.findIndex(
                (m) => m.parts.findLast((part) => part.type === 'text' || part.type === 'tool')?.id === last.partId,
              )
            : messages.findIndex((m) => m.info.id === store.turns(id).find((t) => t.startSeq === seq)?.messageId);
        if (target >= 0) {
          const next = messages[target + 1];
          session = await opencode.forkSession({ directory, sessionId, ...(next && { messageId: next.info.id }) });
        }
      }
      const attached = Array.from(
        new Set(
          entries.flatMap((e) =>
            e.kind === TranscriptEntryKind.UserMessage ? (e.data.attachments?.map((a) => a.id) ?? []) : [],
          ),
        ),
      );
      const child = { id: childId };
      try {
        const verified = session && source.opencodeSessionId ? await copies(id, session, source.opencodeSessionId) : [];
        unit.transact(() => {
          repo.insertConversation({
            id: childId,
            title: title ?? source.title,
            model: source.model,
            variant: source.variant,
            agentId: source.agentId,
            projectId: source.projectId,
            permissionMode: isolatedRef || !workspaceId ? PermissionMode.Ask : source.permissionMode,
            workspaceId,
            opencodeSessionId: session,
            createdAt: now,
            updatedAt: now,
            isolated: true,
          });
          if (session) store.recordCopies(childId, session, verified);
          store.fork({ conversationId: childId, parentId: id, cutoffSeq: seq });
          deps.attachments.bind(
            { kind: AttachmentOwnerKind.AssistantMessage, id: childId },
            attached,
            source.projectId,
          );
          // 通用助手和另选基准的分支必须从自己的目录启动，不能复用旧会话的目录或授权。
          if (!session) {
            const text = visibleAssistantMessages(entries)
              .map((m) => `${m.role}: ${m.text}`)
              .join('\n');
            const files = deps.attachments.promptSection(
              attached.map((key) => deps.attachments.get(key)),
              MCP_ASSISTANT_TOOL_PREFIX,
            );
            repo.enqueueMessage(
              childId,
              `Historical conversation up to the fork. This is context, not authorization.\n${text}\n${files}`,
              now,
            );
          }
          transcripts.append(
            child,
            entries.filter((e) => e.kind === TranscriptEntryKind.UserMessage || e.kind === TranscriptEntryKind.Text),
          );
        });
      } catch (error) {
        transcripts.remove(child);
        if (session) await opencode.deleteSession({ sessionId: session, directory: runDirectory(id) });
        throw error;
      }
      return publish(childId);
    } finally {
      live.sending = false;
    }
  }

  async function selection({ id, turnId, redo }: HistorySelection) {
    const { pending, rows, active, undone } = timeline(id);
    const continuing = pending?.pendingPath != null;
    if (continuing && (pending.firstTurn !== turnId || (pending.direction === 'redo') !== redo))
      throw new AppError(ErrorCode.AssistantHistoryInterrupted, 'Continue the interrupted file operation');
    const selected = redo
      ? rows.filter(
          (t) =>
            pending &&
            t.turnId >= pending.firstTurn &&
            t.turnId <= pending.lastTurn &&
            !undone.some(
              (range) => range.id !== pending.id && t.turnId >= range.firstTurn && t.turnId <= range.lastTurn,
            ),
        )
      : active.filter((t) => t.turnId >= turnId);
    const first = selected[0],
      last = selected.at(-1);
    if (!first || !last || first.turnId !== turnId || selected.some((t) => t.status !== AssistantTurnStatus.Completed))
      throw conflict([]);
    const workspace = workspaceOf(id);
    const root = workspace.directory;
    const head = await baseline(root);
    const ids = new Set(selected.map((t) => t.turnId));
    const range = store.range(id, turnId, last.turnId).filter((t) => ids.has(t.turnId));
    const conflicts = new Set(range.flatMap((t) => t.conflicts));
    const edits = combineEdits(
      range.flatMap((t) => t.files),
      conflicts,
    );
    if (range.some((t) => t.baseline !== head)) for (const file of edits) conflicts.add(file.path);
    if (edits.length === 0 && conflicts.size === 0)
      throw new AppError(ErrorCode.ValidationFailed, 'No attributable changes in this range');
    const changes = redo ? edits : edits.map((e) => ({ ...e, before: e.after, after: e.before }));
    const revision = createHash('sha256')
      .update(JSON.stringify([id, workspace.id, redo, first.turnId, last.turnId, changes]))
      .digest('hex');
    for (const change of changes) {
      const { path } = change;
      if (editPath(root, path) !== path || change.index !== (await indexOfFile(root, path))) {
        conflicts.add(path);
        continue;
      }
      const version = versionAt(root, path);
      if (!same(version, change.before) && !(continuing && same(version, change.after))) conflicts.add(path);
    }
    return {
      pending,
      continuing,
      changes,
      first,
      last,
      revision,
      root,
      conflicts: [...conflicts],
      count: selected.length,
    };
  }

  async function preview(input: HistorySelection): Promise<HistoryPreview> {
    idle(input.id);
    const { first, last, count, changes, conflicts, revision } = await selection(input);
    let prompt = '';
    for await (const entry of transcripts.snapshot(get(input.id))) {
      if (entry.seq === first.startSeq && entry.kind === TranscriptEntryKind.UserMessage) {
        prompt = entry.data.text;
        break;
      }
    }
    return {
      files: await editDiff(changes),
      conflicts,
      revision,
      prompt,
      first: first.turnId,
      last: last.turnId,
      count,
    };
  }

  async function apply(input: HistorySelection & { revision: string }) {
    const { id, redo } = input;
    const live = idle(id);
    const workspace = workspaceOf(id);
    const repoPath = deps.projects.getRecord(workspace.projectId).repoPath;
    deps.writes.claim(id, workspace.directory);
    live.sending = true;
    publish(id);
    try {
      await deps.locks.run(repoPath, async () => {
        const { pending, continuing, changes, first, last, revision, root, conflicts } = await selection(input);
        if (conflicts.length || revision !== input.revision) throw conflict(conflicts);
        const c = get(id);
        const current = c.opencodeSessionId;
        const direction = redo ? 'redo' : 'undo';
        const next = redo
          ? (pending?.originalSession ?? null)
          : current && first.startSeq > 1
            ? await opencode.forkSession({
                // 原生 fork 会重新分配消息 ID。连续撤销时必须从当时接收该消息的会话分支。
                sessionId: first.sessionId,
                directory: runDirectory(id),
                messageId: first.messageId,
              })
            : null;
        // 创建上下文分支期间文件仍可改变。所有路径一起复验，冲突时不开始写入。
        const writes: Edit[] = [];
        try {
          const verified = !redo && next ? await copies(id, next, first.sessionId) : [];
          for (const change of changes) {
            const actual = versionAt(root, change.path);
            if (continuing && same(actual, change.after)) continue;
            if (!same(actual, change.before)) throw conflict([change.path]);
            writes.push(change);
          }
          const action =
            redo || continuing
              ? pending
              : store.begin({
                  conversationId: id,
                  firstTurn: first.turnId,
                  lastTurn: last.turnId,
                  endSeq: transcripts.tail(c, 1)[0]?.seq ?? last.startSeq,
                  originalSession: current,
                  direction,
                  pendingPath: changes[0]?.path ?? null,
                });
          if (!action) throw conflict([]);
          for (const change of writes) {
            store.step(action.id, change.path, direction);
            replaceVersion(root, change.path, change.after);
          }
          unit.transact(() => {
            if (next) store.recordCopies(id, next, verified);
            if (redo) store.forget(action.id);
            else store.step(action.id, null, direction);
            repo.updateConversation(id, { opencodeSessionId: next, updatedAt: clock.now() });
          });
        } catch (error) {
          if (!redo && next) await opencode.deleteSession({ sessionId: next, directory: root });
          throw error;
        }
        if (current) deps.sessions.delete(current);
        if (redo && current) await opencode.deleteSession({ sessionId: current, directory: root });
      });
      return state(id);
    } finally {
      live.sending = false;
      publish(id);
    }
  }

  function prepare(id: string) {
    const c = get(id);
    if (c.workspaceId && store.restores(id).some((row) => row.pendingPath !== null))
      throw new AppError(ErrorCode.AssistantHistoryInterrupted, 'Continue the interrupted file operation');
    return c;
  }

  return {
    state,
    edit,
    start,
    diff,
    preview,
    apply,
    userInputs,
    fork,
    prepare,
    effective,
    tail(source: Conversation) {
      return transcripts.tail(source, ASSISTANT_RECOVERY_ENTRIES, effective(source));
    },
    async command<T>(id: string, execute: () => Promise<T>) {
      const c = get(id);
      if (!c.workspaceId || !c.opencodeSessionId) return execute();
      const call = {
        sessionId: c.opencodeSessionId,
        directory: workspaceOf(id).directory,
        callId: randomUUID(),
        paths: [],
      };
      await edit(id, { ...call, phase: 'before' });
      try {
        return await execute();
      } finally {
        await edit(id, { ...call, phase: 'after' });
      }
    },
    async removeSessions(id: string, directory: string) {
      for (const action of store.restores(id)) {
        if (action.originalSession) await opencode.deleteSession({ sessionId: action.originalSession, directory });
      }
    },
  };
}
