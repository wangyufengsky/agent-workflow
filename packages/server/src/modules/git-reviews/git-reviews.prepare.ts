import { randomUUID } from 'node:crypto';
import { EMPTY_SECTION, PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  DESIGN_IMPACT_PROMPT_MAX_BYTES,
  type DiffFile,
  ErrorCode,
  GitReviewTarget,
  type GitReviewTargetInput,
  type ProjectDTO,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import { type createDesignsRepo, type createReviewKnowledgeReader, screenDesignImpact } from '../designs/index.ts';
import type { ResolveCheckout } from '../git/index.ts';
import { reviewCheckout } from './git-reviews.checkout.ts';
import { buildGitComparison, OMIT_REVIEW_COMPARISON, renderGitComparison } from './git-reviews.comparison.ts';
import { recordWorktreeFiles } from './git-reviews.evidence.ts';
import { renderDesignImpact } from './git-reviews.impact.ts';
import { readCommands, resolveTarget } from './git-reviews.target.ts';

export type ReviewPreparation = {
  resolveCheckout: ResolveCheckout;
  designs: Pick<ReturnType<typeof createDesignsRepo>, 'findDesign'>;
  readKnowledge: ReturnType<typeof createReviewKnowledgeReader>;
  clock: Clock;
  prompts: Prompts;
};

/** 专员只在实际派发的目录读取改动，提交范围使用已解析的端点（27 §4.3）。 */
const SCOPE: Record<GitReviewTarget, (label: string) => string> = {
  [GitReviewTarget.Worktree]: (label) => `The uncommitted changes in your current worktree (${label}).`,
  [GitReviewTarget.Commit]: (label) => `Commit ${label}.`,
  [GitReviewTarget.Branch]: (label) => `Branch ${label}, from where it left the project's default branch.`,
  [GitReviewTarget.Range]: (label) => `The changes ${label}.`,
  [GitReviewTarget.Compare]: (label) =>
    `Compare the two frozen endpoints ${label} directly. Trace business changes against both versions.`,
};

const fileLine = (f: DiffFile) =>
  `- ${f.oldPath ? `\`${f.oldPath}\` → ` : ''}\`${f.path}\` (${f.status}${f.additions === null ? ', binary' : `, +${f.additions} −${f.deletions ?? 0}`})`;

export function reviewPatterns(designs: ReviewPreparation['designs'], designId: string | null) {
  return designId === null ? [] : (designs.findDesign(designId)?.excludePatterns ?? []);
}

/** 提示、报告和尝试从同一次解析取得目录、范围和设计，避免分开读取时指向不同版本。 */
export async function prepareReview(
  deps: ReviewPreparation,
  project: ProjectDTO,
  input: GitReviewTargetInput,
  focus: string | undefined,
  workspaceId?: string,
) {
  const source = await deps.resolveCheckout(project.id, workspaceId);
  const { directory } = source;
  const target = await resolveTarget(source, project.defaultBranch, input);
  if (target.files.length === 0 && target.target !== GitReviewTarget.Compare) {
    throw new AppError(ErrorCode.ValidationFailed, 'There are no changes to review', {
      issues: [{ path: ['target'], message: 'no changes' }],
    });
  }
  const selection = await deps.readKnowledge(project.id, target.to, directory);
  const comparison =
    target.target === GitReviewTarget.Compare
      ? buildGitComparison(await deps.readKnowledge(project.id, target.from, directory), selection, target.files)
      : undefined;
  const screened = screenDesignImpact(selection, target.files);
  const alignment = comparison ? `${renderGitComparison(comparison, DESIGN_IMPACT_PROMPT_MAX_BYTES / 2)}\n\n` : '';
  const { context, truncated } = renderDesignImpact(
    screened,
    DESIGN_IMPACT_PROMPT_MAX_BYTES - Buffer.byteLength(alignment),
  );
  const snapshotId = selection.knowledge?.designId ?? null;
  const exclusions = target.to === null ? reviewPatterns(deps.designs, snapshotId) : [];
  const files = target.to === null ? await recordWorktreeFiles(directory, target.files, exclusions) : target.files;
  // 工作区取证期间用户可能删除设计，报告仍保留本次实际使用的匹配度和提交。
  const designId = snapshotId !== null && deps.designs.findDesign(snapshotId) ? snapshotId : null;
  const review = {
    id: randomUUID(),
    projectId: project.id,
    target: target.target,
    checkout: {
      ...reviewCheckout(project, source, workspaceId),
      ...(exclusions.length > 0 && { excludePatterns: exclusions }),
    },
    label: target.label,
    fromSha: target.from,
    parent: target.parent,
    toSha: target.to,
    focus: focus ?? null,
    attemptId: randomUUID(),
    files: files.map((file) => {
      const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
      const uncovered = paths.filter((path) => screened.uncoveredPathSet.has(path));
      return uncovered.length ? { ...file, designUncovered: uncovered } : file;
    }),
    designId,
    designSnapshotSha: selection.knowledge?.sourceSnapshot.commitSha ?? null,
    designMatch: selection.match,
    impactTruncated: truncated,
    comparison,
    createdAt: deps.clock.now(),
  };
  const scope = SCOPE[target.target](review.label);
  const prompt = renderTemplate(deps.prompts[PromptName.StartGitReview], {
    projectName: project.name,
    designImpact: alignment + context,
    scope: comparison ? scope : `${scope}\n${OMIT_REVIEW_COMPARISON}`,
    readCommands: readCommands(target),
    files: target.files.map(fileLine).join('\n'),
    focus: focus ?? EMPTY_SECTION,
  });
  return { review, directory, prompt };
}
