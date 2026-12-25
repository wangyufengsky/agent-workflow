import {
  type AssistantConfirmationDTO,
  fullGitCommitShaSchema,
  GitReviewTarget,
  type GitReviewTargetInput,
  gitCreateCommitOp,
  gitReviewTargetInputSchema,
  type OperationContract,
  startGitReviewOp,
} from '@aw/shared';
import type { ReactNode } from 'react';
import { CONFIRMATION_COPY as C } from '../../copy/assistant.ts';
import { GIT_COPY } from '../../copy/git.ts';
import { GIT_REVIEW_COPY } from '../../copy/git-review.ts';
import styles from './cards.module.css';
import { InputSummary } from './input-summary.tsx';

type Target = NonNullable<AssistantConfirmationDTO['gitTarget']>;
type Ref = NonNullable<Target['refs']>[number];

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.param}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** 审查允许同分支继续提交，申请时的 HEAD 只描述当时的位置。 */
function Location({ target, review }: { target: Target; review?: boolean }) {
  return (
    <>
      <Row label={C.gitTarget}>
        {target.isolated ? C.gitIsolated : C.gitMain}
        {target.workspaceId && (
          <span className="mono" title={target.workspaceId}>
            {` · ${target.workspaceId.slice(0, 8)}`}
          </span>
        )}
      </Row>
      <Row label={C.gitBranch}>
        <span className="mono">{target.branch ?? C.gitDetached}</span>
      </Row>
      <Row label={review ? C.reviewHead : C.gitHead}>
        <span className="mono" title={target.head ?? undefined}>
          {target.head?.slice(0, 12) ?? C.gitUnborn}
        </span>
      </Row>
    </>
  );
}

function Version({ label, resolved, fallback }: { label: string; resolved: Ref | undefined; fallback: string }) {
  const value = resolved?.sha ?? fallback;
  const name = resolved?.name.replace(/^refs\/heads\//, '');
  return (
    <Row label={label}>
      <span className="mono" title={value}>
        {name && name !== value && `${name} · `}
        {fullGitCommitShaSchema.safeParse(value).success ? value.slice(0, 12) : value}
      </span>
    </Row>
  );
}

function ReviewScope({ scope, target }: { scope: GitReviewTargetInput; target: Target | undefined }) {
  const [first, second] = target?.refs ?? [];
  switch (scope.kind) {
    case GitReviewTarget.Worktree:
      return (
        <>
          <Row label={C.reviewScope}>{GIT_COPY.uncommitted}</Row>
          {target ? (
            <Location target={target} review />
          ) : (
            <Row label={C.gitTarget}>
              {scope.workspaceId ? GIT_REVIEW_COPY.workspaceId(scope.workspaceId) : C.gitMain}
            </Row>
          )}
        </>
      );
    case GitReviewTarget.Commit:
      return (
        <>
          <Row label={C.reviewScope}>{C.reviewCommit}</Row>
          <Version label={C.reviewCommitId} resolved={first} fallback={scope.sha} />
          {scope.parent !== undefined && <Row label={C.reviewBase}>{C.reviewParent(scope.parent)}</Row>}
        </>
      );
    case GitReviewTarget.Branch:
      return (
        <>
          <Row label={C.reviewScope}>{C.reviewDiverged}</Row>
          <Version label={C.reviewBranch} resolved={first} fallback={scope.branch} />
          {second && <Version label={C.reviewDefault} resolved={second} fallback={second.name} />}
        </>
      );
    case GitReviewTarget.Range:
    case GitReviewTarget.Compare: {
      const range = scope.kind === GitReviewTarget.Range;
      return (
        <>
          <Row label={C.reviewScope}>{range ? C.reviewSince : GIT_COPY.compare}</Row>
          <Version label={range ? C.reviewReference : C.reviewFrom} resolved={first} fallback={scope.from} />
          <Version label={C.reviewTo} resolved={second} fallback={scope.to} />
        </>
      );
    }
  }
}

export function gitConfirmationNote({ operationId, input, gitTarget }: AssistantConfirmationDTO) {
  if (operationId === gitCreateCommitOp.id) return C.gitCommitConfirm;
  if (operationId !== startGitReviewOp.id) return C.gitConfirm;
  const scope = gitReviewTargetInputSchema.safeParse(input.target).data;
  if (!scope || !gitTarget) return scope?.kind === GitReviewTarget.Worktree ? C.reviewLegacy : C.gitConfirm;
  if (scope.kind !== GitReviewTarget.Worktree) return C.reviewFixed;
  return gitTarget.branch === null ? C.reviewDetached : C.reviewPending;
}

export function GitProposal({
  confirmation: { input, gitTarget: target },
  operation,
}: {
  confirmation: AssistantConfirmationDTO;
  operation: OperationContract;
}) {
  if (operation.id === startGitReviewOp.id) {
    const scope = gitReviewTargetInputSchema.safeParse(input.target).data;
    return (
      <InputSummary operation={operation} input={{ id: target?.projectId ?? input.id, focus: input.focus }}>
        {scope ? <ReviewScope scope={scope} target={target} /> : <Row label={C.reviewScope}>{C.reviewUnavailable}</Row>}
      </InputSummary>
    );
  }

  if (!target) return null;
  const { checkout: _checkout, workspaceId: _workspaceId, main: _main, ...fields } = input;
  return (
    <InputSummary operation={operation} input={fields}>
      <Location target={target} />
      {target.prune && (
        <Row label={C.gitPrune(target.prune.length)}>
          {target.prune.map(({ id, branch }) => (
            <div className="mono" key={id}>
              {branch}
            </div>
          ))}
        </Row>
      )}
      {target.staged && (
        <Row label={C.gitStaged(target.staged.length)}>
          <pre className={styles.json}>{target.staged.join('\n')}</pre>
        </Row>
      )}
      {target.refs && (
        <Row label={C.gitRefs}>
          {target.refs.map(({ name, sha }) => (
            <div className="mono" key={name} title={sha}>
              {name} · {sha.slice(0, 12)}
            </div>
          ))}
        </Row>
      )}
      {target.remote && <Row label={C.gitRemote}>{target.remote}</Row>}
    </InputSummary>
  );
}
