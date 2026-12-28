import {
  AttemptStatus,
  DevelopmentWorkspaceKind,
  type GitFindingDTO,
  type GitReviewDTO,
  GitReviewTarget,
  type GitReviewTargetInput,
  PermissionMode,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Elapsed } from '../../components/elapsed.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { STREAM_COPY } from '../../copy/attempts.ts';
import { formatDateTime } from '../../copy/common.ts';
import { GIT_COPY as C } from '../../copy/git.ts';
import { GIT_REVIEW_COPY as R } from '../../copy/git-review.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { AttemptView } from '../attempts/attempt-view.tsx';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import styles from './git.module.css';
import { gitReviewQuery, useStartReview, useStopReview } from './git.queries.ts';
import { isActiveReview } from './git-parts.tsx';
import { ReviewPermissionPicker } from './review-permission-picker.tsx';
import { ReviewResult } from './review-result.tsx';

function StartReview({
  start,
  target,
  again,
  onStarted,
}: {
  start: ReturnType<typeof useStartReview>;
  target: GitReviewTargetInput;
  again: boolean;
  onStarted: (id: string) => void;
}) {
  const [focus, setFocus] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(PermissionMode.Ask);
  return (
    <div className={`card ${styles.startReview}`}>
      <p className="hint">{C.reviewStartHint}</p>
      <div className="field">
        <label className="label" htmlFor="review-focus">
          {C.reviewFocus}
        </label>
        <input
          id="review-focus"
          className="input"
          placeholder={C.reviewFocusPlaceholder}
          value={focus}
          onChange={(e) => setFocus(e.target.value)}
        />
      </div>
      <div className="row">
        <PermissionPicker
          scope="review"
          value={permissionMode}
          onChange={setPermissionMode}
          disabled={start.isPending}
        />
        <Button
          variant="brand"
          icon="sparkle"
          pending={start.isPending}
          onClick={() =>
            start.mutate(
              { target, permissionMode, ...(focus.trim() === '' ? {} : { focus: focus.trim() }) },
              { onSuccess: (review) => onStarted(review.id) },
            )
          }
        >
          {again ? C.reviewAgain : C.reviewRun}
        </Button>
      </div>
      {start.isError && <ErrorState error={start.error} />}
    </div>
  );
}

/**
 * An AI review of one diff (27 §4.5): start one, watch it run, read its verdict and findings, jump to a finding's
 * line, and turn the chosen findings into a fix task.
 */
export function ReviewPanel({
  projectId,
  target,
  reviews,
  selectedReviewId,
  onSelectReview,
  onLocate,
}: {
  projectId: string;
  target: GitReviewTargetInput;
  /** Reviews of this diff, newest first. */
  reviews: readonly GitReviewDTO[];
  selectedReviewId?: string | undefined;
  onSelectReview?: (id: string) => void;
  onLocate?: ((finding: GitFindingDTO) => void) | undefined;
}) {
  const [pickedId, setPickedId] = useState<string | undefined>(undefined);
  const selectReview = onSelectReview ?? setPickedId;
  // 进度事件可能先于创建响应到达。按钮会随报告状态卸载，面板仍须接收新审查的链接。
  const start = useStartReview(projectId);
  const stop = useStopReview(projectId);
  const review = reviews.find((r) => r.id === (selectedReviewId ?? pickedId)) ?? reviews[0];
  // The assistant is told which review the user is looking at (15 §2), not only which view.
  const setShownGitReview = useUiStore((s) => s.setShownGitReview);
  const shownId = review?.id;
  const worktree = useQuery({
    ...gitReviewQuery(shownId ?? ''),
    enabled: review?.target === GitReviewTarget.Worktree && review.workspaceId === undefined,
    refetchOnWindowFocus: 'always',
  });
  useEffect(() => {
    if (shownId === undefined) return;
    setShownGitReview(shownId);
    return () => setShownGitReview(null);
  }, [shownId, setShownGitReview]);
  if (review === undefined) return <StartReview start={start} target={target} again={false} onStarted={selectReview} />;
  const index = reviews.length - reviews.indexOf(review);
  const running = isActiveReview(review);
  const current = worktree.data ?? review;
  const unavailable = current.worktreeAvailable === false;
  return (
    <div className={styles.review} data-testid="git-review">
      <div className={styles.reviewTop}>
        {reviews.length > 1 ? (
          <select
            className="select fit"
            aria-label={C.reviewStart}
            value={review.id}
            onChange={(e) => selectReview(e.target.value)}
          >
            {reviews.map((r, i) => (
              <option key={r.id} value={r.id}>
                {C.reviewOf(reviews.length - i, formatDateTime(r.createdAt))}
              </option>
            ))}
          </select>
        ) : (
          <span>{C.reviewOf(index, formatDateTime(review.createdAt))}</span>
        )}
        {review.target === GitReviewTarget.Worktree && (
          <div className={styles.reviewScope}>
            <span className="badge">{R.checkout[review.workspaceKind ?? DevelopmentWorkspaceKind.Direct]}</span>
            <code>{review.workspaceId ? R.workspaceId(review.workspaceId) : review.label}</code>
            {review.status !== AttemptStatus.Succeeded && (
              <span className="mono" title={review.from}>
                {C.scope(review.from, review.to)}
              </span>
            )}
          </div>
        )}
        <span className={styles.spacer} />
        {running && <Elapsed since={review.createdAt} />}
        {running && <ReviewPermissionPicker key={review.id} review={review} />}
        {running && (
          <Button size="sm" icon="stop" pending={stop.isPending} onClick={() => stop.mutate(review.id)}>
            {C.reviewStop}
          </Button>
        )}
      </div>
      {unavailable && (
        <p className="banner warn" role="status">
          {R.worktreeUnavailable}
        </p>
      )}
      {current.worktreeChanged === true && (
        <p className="banner warn" role="status">
          {R.worktreeDrift}
        </p>
      )}
      <AttemptView
        key={review.attemptId}
        attemptId={review.attemptId}
        title={STREAM_COPY.reviewTitle}
        canAbort={false}
        foldOnEnd
      />
      {(review.status === AttemptStatus.Failed || review.status === AttemptStatus.Interrupted) && (
        <div className="banner warn" role="status">
          <Icon name="alert" />
          <div>{C.reviewFailed}</div>
        </div>
      )}
      {review.status === AttemptStatus.Aborted && <p className="hint">{C.reviewStopped}</p>}
      {review.status === AttemptStatus.Succeeded && (
        <ReviewResult key={review.id} review={review} projectId={projectId} onLocate={onLocate} />
      )}
      {!running && !unavailable && <StartReview start={start} target={target} again onStarted={selectReview} />}
    </div>
  );
}
