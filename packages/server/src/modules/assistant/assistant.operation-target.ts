import {
  AppError,
  askKnowledgeOp,
  createDeckOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  followUpKnowledgeOp,
  GitCheckoutKind,
  GitReviewTarget,
  getDeckOp,
  getKnowledgeOp,
  getTaskOp,
  gitCheckoutSchema,
  gitMergeOp,
  gitMergeWithAiOp,
  gitReviewTargetInputSchema,
  hasCodeSource,
  InputRef,
  knowledgeSourcesSchema,
  knowledgeUsesProjectFiles,
  listDesignTemplatesOp,
  listGitReviewsOp,
  type OperationContract,
  OperationRisk,
  startGitReviewOp,
} from '@aw/shared';
import { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import type { DecksService } from '../decks/index.ts';
import { mergeSource, resolveCommit } from '../git/index.ts';
import { invalidArguments } from './assistant.app-tools.ts';
import { denied, jobFor } from './assistant.collaboration-scope.ts';
import type { Conversation } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';

const details = new Map<string, InputRef>([
  [getTaskOp.id, InputRef.Task],
  [getDeckOp.id, InputRef.Deck],
  [getKnowledgeOp.id, InputRef.KnowledgeConversation],
  [followUpKnowledgeOp.id, InputRef.KnowledgeConversation],
]);

// 只读角色的明细入口仅用于核实本次讨论。已有 Build 角色仍按原业务权限访问。
export function assertWorkDetail(assistant: AssistantService, origin: Conversation, operation: string, id: unknown) {
  const kind = details.get(operation);
  if (!kind || !origin.workspaceId || assistant.developmentRole(origin.id) === DevelopmentRole.Build) return;
  const items = assistant.work.list(assistant.work.visibleFamily(origin.id));
  if (!items.some((item) => item.kind === kind && item.id === id))
    throw new AppError(ErrorCode.McpToolNotAllowed, 'Open the original work in its source conversation');
}

// 主会话可以查阅跨项目的调查结果。写入仍须使用目标项目，委派另由 delegatedOperation 核对。
export function assertWorkProject(
  assistant: AssistantService,
  projectId: string | null,
  contract: OperationContract,
  input: Record<string, unknown>,
) {
  if (!projectId || contract.risk === OperationRisk.Read) return;
  const field = contract.refs?.taskId === InputRef.Task ? 'taskId' : 'id';
  const kind = contract.refs?.[field];
  if (
    kind !== InputRef.Task &&
    kind !== InputRef.Deck &&
    kind !== InputRef.KnowledgeConversation &&
    kind !== InputRef.InboxItem
  )
    return;
  const project = assistant.work.projectOf(kind, z.string().parse(input[field]));
  if (project && project !== projectId)
    throw new AppError(ErrorCode.McpToolNotAllowed, 'Use the original work in the target project');
}

function usesFiles(contract: OperationContract, input: Record<string, unknown>) {
  if (contract.id !== askKnowledgeOp.id || input.sources === undefined) return true;
  return knowledgeUsesProjectFiles(knowledgeSourcesSchema.parse(input.sources));
}

/** 先区分业务对象和工作树，再从服务端补齐允许缺省的参数。HTTP 按原契约直接走领域服务。 */
export async function operationTarget(
  db: DbExecutor,
  development: AssistantService['development'],
  decks: Pick<DecksService, 'materialProject'>,
  c: Conversation,
  contract: OperationContract,
  given: Record<string, unknown>,
) {
  const key = contract.projectContext;
  if (!key) return given;
  const codeSource = hasCodeSource(contract);
  // 通用文稿和冻结资料有自己的归属。没有提出项目代码请求时不能因当前在项目对话中就扩大读取权限。
  const unspecified = given.workspaceId === undefined && given.main === undefined;
  let id = given[key];
  if (contract.id === createDeckOp.id && id === undefined) {
    const draft = createDeckOp.input.safeParse(given);
    if (!draft.success) throw invalidArguments(draft.error);
    // 关联任务、问答等对象也可能引入项目。网页与附件只在批准后生成资料快照。
    id = decks.materialProject(draft.data.materials);
    if (id === undefined && unspecified) return given;
  }
  id ??= c.projectId;
  if (contract.id === listDesignTemplatesOp.id && id == null && unspecified) return given;
  if (typeof id !== 'string' || !id)
    throw new AppError(ErrorCode.ValidationFailed, 'Specify the AW project ID', {
      issues: [{ path: [key], message: 'AW project ID is required outside a project conversation' }],
    });
  const delegated = jobFor(db, c.id);
  const review = contract.id === startGitReviewOp.id ? gitReviewTargetInputSchema.parse(given.target) : undefined;
  if (
    delegated &&
    (c.projectId !== id ||
      (contract.risk !== OperationRisk.Read && !contract.input.shape.checkout && !review && !codeSource))
  )
    throw denied();
  const input = { ...given, [key]: id };
  const own = c.projectId === id ? c.workspaceId : null;
  if (codeSource) {
    const parsed = contract.input.safeParse(input);
    if (!parsed.success) throw invalidArguments(parsed.error);
    if (!usesFiles(contract, input) && unspecified) return input;
    const workspaceId = given.main === true ? null : (given.workspaceId ?? own);
    if (delegated && workspaceId !== own) throw denied();
    if (typeof workspaceId === 'string') {
      await development.resolveForConversation(c, id, workspaceId);
      return { ...input, workspaceId };
    }
    if (unspecified) await requireSelection(development, id, ['workspaceId'], 'workspaceId or main=true');
    return input;
  }
  const source = () => development.resolveForConversation(c, id, own ?? undefined);
  if (contract.id === listGitReviewsOp.id && typeof given.to === 'string') {
    return { ...input, to: await resolveCommit((await source()).directory, given.to) };
  }
  if (review && review.kind !== GitReviewTarget.Worktree) {
    const { directory } = await source();
    const commit = (ref: string) => resolveCommit(directory, ref);
    if (review.kind === GitReviewTarget.Commit)
      return { ...input, target: { ...review, sha: await commit(review.sha) } };
    if (review.kind === GitReviewTarget.Branch) {
      const { branch, sha } = await mergeSource(directory, review.branch);
      return { ...input, target: { ...review, branch: branch ?? sha } };
    }
    const [from, to] = await Promise.all([commit(review.from), commit(review.to)]);
    return { ...input, target: { ...review, from, to } };
  }
  // 显式分支保留名字供任务归属检查。HEAD、相对版本和工作树局部引用在来源处固定，合并时不能在目标树重新解释。
  if (
    (contract.id === gitMergeOp.id || contract.id === gitMergeWithAiOp.id) &&
    typeof given.source === 'string' &&
    given.source
  ) {
    const src = await source();
    const { branch, sha } = await mergeSource(src.directory, given.source);
    return { ...input, source: branch ?? sha };
  }
  if (!review && !contract.input.shape.checkout) return input;
  const selected = review
    ? review.main
      ? { kind: GitCheckoutKind.Main }
      : review.workspaceId
        ? { kind: GitCheckoutKind.Workspace, workspaceId: review.workspaceId }
        : undefined
    : given.checkout === undefined
      ? undefined
      : gitCheckoutSchema.parse(given.checkout);
  if (delegated && selected && (selected.kind !== GitCheckoutKind.Workspace || selected.workspaceId !== own))
    throw denied();
  if (selected) return input;
  if (own)
    return review
      ? { ...input, target: { ...review, workspaceId: own } }
      : { ...input, checkout: { kind: GitCheckoutKind.Workspace, workspaceId: own } };
  await requireSelection(
    development,
    id,
    review ? ['target', 'workspaceId'] : ['checkout'],
    review ? 'target.workspaceId or target.main=true' : 'checkout',
  );
  return review
    ? { ...input, target: { ...review, main: true } }
    : { ...input, checkout: { kind: GitCheckoutKind.Main } };
}

async function requireSelection(
  development: AssistantService['development'],
  id: string,
  path: string[],
  field: string,
) {
  const options = (await development.choices(id)).filter((w) => w.kind === DevelopmentWorkspaceKind.Isolated);
  if (options.length)
    throw new AppError(
      ErrorCode.ValidationFailed,
      `Several working trees are available. Use worktrees_list and specify ${field}.`,
      {
        issues: [{ path, message: 'Select the main checkout or an active workspace ID' }],
        workspaces: options.map(({ workspaceId, branch, busy }) => ({ workspaceId, branch, busy })),
      },
    );
}
