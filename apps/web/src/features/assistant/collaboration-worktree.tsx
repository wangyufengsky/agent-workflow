import {
  type AssistantConversationDTO,
  applyDelegationOp,
  type DelegationChanges,
  type DelegationDTO,
  DevelopmentRole,
  discardDelegationWorktreeOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import s from './collaboration.module.css';
import { delegationChangesQuery, refreshDelegationWorktree } from './collaboration.queries.ts';
import { fileStatusBadge, summarizeDiffStats } from './workspace-changes.tsx';

type Props = { conversation: AssistantConversationDTO };

const MAX_VISIBLE_WORKTREE_FILES = 8;

type WorktreeNotice =
  | { kind: 'applied'; count: number; released: boolean; retained: boolean; empty: boolean; destination: string }
  | { kind: 'discarded' };

export function WorkspaceModeBadge({ job }: { job: DelegationDTO }) {
  if (job.role !== DevelopmentRole.Build) return null;
  const mode = job.isolated ? (job.workspaceReleased ? 'released' : 'isolated') : job.direct ? 'direct' : 'shared';
  const label = C.workspaceMode[mode];
  const title = C.workspaceMode[`${mode}Title`];
  return (
    <span className={s.workspaceBadge} data-mode={mode} title={title}>
      {label}
    </span>
  );
}

type ApplySelection = {
  release: boolean;
  target: NonNullable<DelegationChanges['target']>;
  revision: string;
};

function targetName(target: ApplySelection['target']) {
  return [target.projectName, C.destination[target.kind], target.branch ?? C.detached].join(' · ');
}
function WorktreeLocations({ view, job }: { view: DelegationChanges; job: DelegationDTO }) {
  const { target, branch, commit, baseSha } = view;
  return (
    <div className={s.locations}>
      <dl>
        <dt>{C.sourceTree}</dt>
        <dd>
          <strong>{branch ?? C.detached}</strong>
          <span>
            {C.startingPoint} <code>{baseSha.slice(0, 9)}</code>
            {commit && commit !== baseSha && <code> → {commit.slice(0, 9)}</code>}
          </span>
        </dd>
        {target && (
          <>
            <dt>{C.targetTree}</dt>
            <dd>
              <strong>{targetName(target)}</strong>
              {target.head && <code>{target.head.slice(0, 9)}</code>}
            </dd>
          </>
        )}
      </dl>
      <details>
        <summary>{C.sourcePaths}</summary>
        <dl>
          <dt>{C.sourceTree}</dt>
          <dd>
            <code>{job.directory}</code>
          </dd>
          {target && (
            <>
              <dt>{C.targetTree}</dt>
              <dd>
                <code>{target.directory}</code>
              </dd>
            </>
          )}
        </dl>
      </details>
    </div>
  );
}

function ActiveWorktreeChanges({
  conversation: c,
  job,
  child,
  onNotice,
}: Props & {
  job: DelegationDTO;
  child: AssistantConversationDTO | undefined;
  onNotice(notice: WorktreeNotice): void;
}) {
  const client = useQueryClient();
  const changes = useQuery(delegationChangesQuery(c.id, job.id));
  const [expanded, setExpanded] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const apply = useMutation({
    mutationFn: ({ release, target, revision }: ApplySelection) =>
      callOperation(applyDelegationOp, {
        id: c.id,
        delegationId: job.id,
        release,
        revision,
        target: { projectId: target.projectId, workspaceId: target.workspaceId },
      }),
    onError: () => changes.refetch(),
    onSuccess: (result, { target, release }) => {
      onNotice({
        kind: 'applied',
        count: result.appliedFiles.length,
        released: result.released,
        empty: result.empty,
        destination: targetName(target),
        retained: release && !result.released,
      });
      return refreshDelegationWorktree(client, c.id, job.childId, !result.empty);
    },
  });
  const discard = useMutation({
    mutationFn: () => callOperation(discardDelegationWorktreeOp, { id: c.id, delegationId: job.id }),
    onSuccess: () => {
      setDiscarding(false);
      onNotice({ kind: 'discarded' });
      return refreshDelegationWorktree(client, c.id, job.childId, false);
    },
  });

  const view = changes.isError ? undefined : changes.data;
  const files = view?.files;
  const stats = files ? summarizeDiffStats(files) : undefined;
  const isLoadedEmpty = files !== undefined && files.length === 0;
  const isRunning = !job.outcome || Boolean(child?.busy);
  const visibleFiles = (expanded ? files : files?.slice(0, MAX_VISIBLE_WORKTREE_FILES)) ?? [];
  const hiddenCount = (files?.length ?? 0) - visibleFiles.length;
  const busy = apply.isPending || discard.isPending;
  const disabled = busy || changes.isFetching || isLoadedEmpty || !view?.revision || !view.target || !!view.blocked;
  function confirm(release: boolean) {
    if (!disabled && view?.target && view.revision)
      apply.mutate({ release, revision: view.revision, target: view.target });
  }

  return (
    <>
      {view && <WorktreeLocations view={view} job={job} />}
      {stats && (
        <div className={s.worktreeStats}>
          <span>{C.worktreeFilesSummary(stats.fileCount)}</span>
          {stats.hasStats && (
            <>
              <span className={s.statAdd}>+{stats.additions}</span>
              <span className={s.statDel}>−{stats.deletions}</span>
            </>
          )}
        </div>
      )}
      {changes.isError ? (
        <ErrorState error={changes.error} onRetry={() => void changes.refetch()} />
      ) : changes.isPending ? (
        <p className="hint">{COMMON_COPY.loading}</p>
      ) : isLoadedEmpty ? (
        <p className={s.worktreeHint}>{C.worktreeNoChanges}</p>
      ) : (
        <ul className={s.worktreeList}>
          {visibleFiles.map((file) => {
            const badge = fileStatusBadge(file.code);
            const pathLabel = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
            return (
              <li key={`${file.code}:${file.path}`} className={s.worktreeRow}>
                <span className={s.worktreeStatus} data-tone={badge.tone}>
                  {badge.label}
                </span>
                <span className={s.worktreePath} title={pathLabel}>
                  {pathLabel}
                </span>
                {(file.additions !== undefined || file.deletions !== undefined) && (
                  <span className={s.worktreeRowStats}>
                    {file.additions !== undefined && <span className={s.statAdd}>+{file.additions}</span>}
                    {file.deletions !== undefined && <span className={s.statDel}>−{file.deletions}</span>}
                  </span>
                )}
              </li>
            );
          })}
          {hiddenCount > 0 && (
            <li className={s.worktreeMore}>
              <Button size="sm" variant="ghost" onClick={() => setExpanded(true)}>
                {C.worktreeMoreFiles(hiddenCount)}
              </Button>
            </li>
          )}
        </ul>
      )}
      {!isRunning && view?.blocked && (
        <p className={s.worktreeNotice} data-tone={view.blocked === 'conflict' ? 'conflict' : 'muted'} role="status">
          {C.applyBlocked[view.blocked]}
        </p>
      )}
      {isRunning ? (
        <p className={s.worktreeHint}>{C.worktreeRunningHint}</p>
      ) : (
        <div className={s.worktreeActions}>
          <Button
            variant="primary"
            size="sm"
            pending={apply.isPending && apply.variables.release}
            disabled={disabled}
            onClick={() => confirm(true)}
          >
            {C.worktreeApplyAndRelease}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            pending={apply.isPending && !apply.variables.release}
            disabled={disabled}
            onClick={() => confirm(false)}
          >
            {C.worktreeApplyKeep}
          </Button>
          <Button
            variant="danger"
            size="sm"
            pending={discard.isPending}
            disabled={apply.isPending || changes.isFetching || !view || view.blocked === 'busy'}
            onClick={() => {
              discard.reset();
              setDiscarding(true);
            }}
          >
            {C.worktreeDiscard}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            pending={changes.isFetching}
            onClick={() => {
              apply.reset();
              discard.reset();
              void changes.refetch();
            }}
          >
            {C.checkTarget}
          </Button>
        </div>
      )}
      {apply.isError && <ErrorState error={apply.error} />}
      <Dialog
        open={discarding}
        onOpenChange={setDiscarding}
        title={C.confirmDiscard}
        footer={
          <>
            <Button onClick={() => setDiscarding(false)} disabled={discard.isPending}>
              {COMMON_COPY.cancel}
            </Button>
            <Button
              variant="danger"
              pending={discard.isPending}
              disabled={isRunning || changes.isFetching || !view || view.blocked === 'busy'}
              onClick={() => discard.mutate()}
            >
              {C.worktreeDiscard}
            </Button>
          </>
        }
      >
        <p>{C.discardWarning}</p>
        <p className={s.discardPath}>
          <code>{job.directory}</code>
        </p>
        {discard.isError && <ErrorState error={discard.error} />}
      </Dialog>
    </>
  );
}

export function IsolatedWorktreeCard({
  conversation: c,
  job,
  child,
}: Props & {
  job: DelegationDTO;
  child: AssistantConversationDTO | undefined;
}) {
  const [notice, setNotice] = useState<WorktreeNotice | null>(null);

  return (
    <section className={s.worktreeCard} aria-label={C.worktreeCardTitle}>
      <div className={s.worktreeHeader}>
        <Icon name="branch" size="sm" />
        <h3 className={s.cardLabel}>{C.worktreeCardTitle}</h3>
      </div>
      {notice && (
        <div
          className={s.worktreeNotice}
          role="status"
          data-tone={notice.kind === 'applied' && !notice.empty ? 'ok' : 'muted'}
        >
          {notice.kind === 'discarded'
            ? C.worktreeDiscarded
            : notice.empty
              ? C.worktreeApplyEmpty(notice.released)
              : C.worktreeApplied(notice.count, notice.destination, notice.released, notice.retained)}
          {notice.kind === 'applied' && !notice.empty && C.appliedUnverified}
        </div>
      )}
      {job.workspaceReleased ? (
        !notice && <p className={s.worktreeHint}>{C.worktreeReleased}</p>
      ) : (
        <ActiveWorktreeChanges conversation={c} job={job} child={child} onNotice={setNotice} />
      )}
    </section>
  );
}
