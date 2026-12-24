import { randomUUID } from 'node:crypto';
import { BuiltinRoleKey, PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  COMMIT_DRAFT_DIFF_MAX_BYTES,
  ErrorCode,
  type GitCheckout,
  GitCheckoutKind,
  SessionAgent,
  type SubmitCommitMessageInput,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import type { AttemptsService } from '../attempts/index.ts';
import { hasStagedChanges, mergeBase, type ResolveCheckout, resolveCommit, runGit } from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';

export type CommitDraftsDeps = {
  clock: Clock;
  log: Logger;
  attempts: AttemptsService;
  projects: ProjectsService;
  resolveCheckout: ResolveCheckout;
  roles: RolesService;
  settings: SettingsService;
  prompts: Prompts;
};

export type CommitDraft = { subject: string; body: string };

/** Subjects of the repository's recent commits the draft should match. */
const RECENT_SUBJECTS = 10;

/** Cut to `max` bytes at a line end, saying so, so a large change still fits one message. */
function truncate(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  const cut = Buffer.from(text).subarray(0, max).toString('utf8');
  return `${cut.slice(0, cut.lastIndexOf('\n'))}\n… (diff truncated)`;
}

/**
 * AI commit message drafts (27 §7.3, D110): a short read-only attempt the request waits for, stopped after
 * the setting `git.commitDraftTimeoutSeconds`. The draft only fills the user's input; nothing is committed.
 */
export function createCommitDrafts({
  clock,
  log,
  attempts,
  projects,
  roles,
  settings,
  prompts,
  resolveCheckout,
}: CommitDraftsDeps) {
  /** Drafts submitted by attempts still running, the requests waiting for them, and their time limits to start. */
  const submitted = new Map<string, CommitDraft>();
  const waiting = new Map<string, (attempt: AttemptDTO) => void>();
  const starting = new Map<string, () => void>();

  attempts.onSignal(({ type, attempt }) => {
    if (attempt.kind !== AttemptKind.CommitMessage) return;
    if (type === 'started') starting.get(attempt.id)?.();
    if (type === 'ended') waiting.get(attempt.id)?.(attempts.get(attempt.id));
  });

  /** What the draft describes: the staged changes, or what merging `from` into `to` brings. */
  async function describe(repo: string, range: { from: string; to: string } | undefined) {
    if (range === undefined) {
      if (!(await hasStagedChanges(repo))) {
        throw new AppError(ErrorCode.GitNothingToCommit, 'Nothing is staged', { path: repo });
      }
      const diff = await runGit(['diff', '--cached', '--stat', '--patch'], { cwd: repo });
      return { scope: 'the staged changes', diff: diff.stdout };
    }
    const base = await mergeBase(repo, range.to, range.from);
    const [subjects, diff] = await Promise.all([
      runGit(['log', '--format=- %s', `${base}..${range.from}`], { cwd: repo }),
      runGit(['diff', '--stat', '--patch', base, range.from], { cwd: repo }),
    ]);
    return {
      scope: `squashing ${range.from} into ${range.to} (its commits:\n${subjects.stdout})`,
      diff: diff.stdout,
    };
  }

  return {
    async draft(
      projectId: string,
      range: { from: string; to: string } | undefined,
      checkout?: GitCheckout,
    ): Promise<CommitDraft> {
      const project = projects.getRepository(projectId);
      attempts.requireReady();
      const workspaceId = checkout?.kind === GitCheckoutKind.Workspace ? checkout.workspaceId : undefined;
      const source = await resolveCheckout(projectId, workspaceId);
      const { directory } = source;
      const pinned = range && {
        from: await resolveCommit(directory, range.from),
        to: await resolveCommit(directory, range.to),
      };
      const { scope, diff } = await describe(directory, pinned);
      const recent = await runGit(['log', `--max-count=${RECENT_SUBJECTS}`, '--format=- %s'], {
        cwd: directory,
        okExitCodes: [0, 128],
      });
      const reviewer = roles.getByKey(BuiltinRoleKey.Reviewer);
      const attemptId = randomUUID();
      const ended = new Promise<AttemptDTO>((resolve) => waiting.set(attemptId, resolve));
      // Not waited on forever: the request is someone at the commit box (27 §7.3). The limit runs once the attempt has
      // a model slot (D186): waiting in line behind other sessions is not the draft taking long.
      let cancelTimer: () => void = () => undefined;
      const arm = () => {
        cancelTimer = clock.schedule(settings.get('git.commitDraftTimeoutSeconds') * 1000, () => {
          // The timer has no caller to report to; the attempt may have ended in the meantime.
          attempts.abort(attemptId).catch((err: unknown) => log.warn({ err, attemptId }, 'commit draft abort failed'));
        });
      };
      try {
        const started = attempts.start({
          id: attemptId,
          kind: AttemptKind.CommitMessage,
          agent: SessionAgent.CodeReviewer,
          projectId: project.id,
          taskId: null,
          nodeId: null,
          roleId: reviewer.id,
          directory,
          beforeLaunch: async () => {
            const current = await resolveCheckout(projectId, workspaceId);
            if (
              current.identity !== source.identity ||
              current.branch !== source.branch ||
              current.head !== source.head
            )
              throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Commit draft workspace changed');
          },
          title: `Commit message · ${project.name}`,
          model: reviewer.model ?? settings.get('ai.defaultModel'),
          prompt: renderTemplate(prompts[PromptName.StartCommitMessage], {
            projectName: project.name,
            scope,
            recentSubjects: recent.exitCode === 0 ? recent.stdout : 'None.',
            diff: truncate(diff, COMMIT_DRAFT_DIFF_MAX_BYTES),
          }),
        });
        // The attempt row exists once `start` returns: queued, or creating its session already.
        if (attempts.get(attemptId).status === AttemptStatus.Queued) starting.set(attemptId, arm);
        else arm();
        await started;
        const attempt = await ended;
        const draft = submitted.get(attemptId);
        if (attempt.status !== AttemptStatus.Succeeded || draft === undefined) {
          throw new AppError(ErrorCode.CommitDraftFailed, 'The AI did not draft a commit message', {
            attemptId,
            ...(attempt.error === null ? {} : { error: attempt.error }),
          });
        }
        return draft;
      } finally {
        cancelTimer();
        starting.delete(attemptId);
        waiting.delete(attemptId);
        submitted.delete(attemptId);
      }
    },

    /** `submit_commit_message` (27 §7.3). */
    submit(attempt: AttemptDTO, input: SubmitCommitMessageInput): void {
      submitted.set(attempt.id, { subject: input.subject, body: input.body ?? '' });
      attempts.markSubmitted(attempt.id);
    },
  };
}
export type CommitDrafts = ReturnType<typeof createCommitDrafts>;
