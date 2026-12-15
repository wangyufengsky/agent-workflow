import {
  askKnowledgeOp,
  changeSessionRuleOp,
  createDeckOp,
  createDeckRequestSchema,
  createTaskOp,
  createTaskRequestSchema,
  DeckMaterialKind,
  delegateConversationOp,
  exportDesignOp,
  followUpKnowledgeOp,
  functionalTestApproveRevisionOp,
  functionalTestRepairOp,
  functionalTestRerunOp,
  incrementalUpdateDesignOp,
  type OperationContract,
  OperationRisk,
  permissionResponseSchema,
  proposeSessionContactOp,
  replySessionOp,
  resolveInboxOp,
  startGitReviewOp,
} from '@aw/shared';

// 问答交接只读原文。下列操作会发起新研究，结果由助手稍后接收（18 §4a）。
export const KNOWLEDGE_QUESTION_OPS = [askKnowledgeOp.id, followUpKnowledgeOp.id] as const;

const CONFIRM_EACH_CALL = new Set([
  functionalTestApproveRevisionOp.id,
  functionalTestRepairOp.id,
  functionalTestRerunOp.id,
  startGitReviewOp.id,
  incrementalUpdateDesignOp.id,
]);

function hasDesignOrReviewMaterial(materials: unknown): boolean {
  return createDeckRequestSchema.shape.materials
    .parse(materials)
    .some(({ kind }) => kind === DeckMaterialKind.Design || kind === DeckMaterialKind.GitReview);
}

const testScopes = createTaskRequestSchema.pick({ functionalTest: true, browserTest: true });

/** 对话档位用于当前范围内的操作。其他会话的权限和独立测试目标需要各自的授权。 */
function requestsNewGrant(operationId: string, input: Record<string, unknown>): boolean {
  if (
    operationId === changeSessionRuleOp.id ||
    operationId === proposeSessionContactOp.id ||
    operationId === replySessionOp.id
  )
    return true;
  if (operationId === resolveInboxOp.id) return permissionResponseSchema.safeParse(input.response).success;
  if (operationId !== createTaskOp.id) return false;
  const { functionalTest, browserTest } = testScopes.parse(input);
  const target = (functionalTest ?? browserTest)?.target;
  return target !== undefined && !target.startsWith('/');
}

export function assistantOperationPolicy(contract: OperationContract, input: Record<string, unknown>) {
  if (contract.id === delegateConversationOp.id && input.allowWrite === false)
    return { risk: OperationRisk.Read, requiresGrant: false };
  if (requestsNewGrant(contract.id, input)) return { risk: OperationRisk.Critical, requiresGrant: true };
  // 任务创建的常规放行记录不能授权新的测试目标、写入接口或后续动作。
  if (
    (contract.id === createTaskOp.id && input.functionalTest !== undefined) ||
    (contract.id === exportDesignOp.id && input.overwrite === true) ||
    (contract.id === createDeckOp.id && hasDesignOrReviewMaterial(input.materials)) ||
    CONFIRM_EACH_CALL.has(contract.id)
  ) {
    return { risk: OperationRisk.Critical, requiresGrant: false };
  }
  return { risk: contract.risk, requiresGrant: false };
}
