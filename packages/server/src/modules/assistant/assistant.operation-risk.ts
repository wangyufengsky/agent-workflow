import {
  createDeckOp,
  createDeckRequestSchema,
  createTaskOp,
  createTaskRequestSchema,
  DeckMaterialKind,
  delegateConversationOp,
  delegationCallSchema,
  exportDesignOp,
  functionalTestApproveRevisionOp,
  functionalTestRepairOp,
  functionalTestRerunOp,
  GitCheckoutKind,
  gitCheckoutSchema,
  gitMergeWithAiOp,
  hasCodeSource,
  incrementalUpdateDesignOp,
  type OperationContract,
  OperationRisk,
  permissionResponseSchema,
  resolveInboxOp,
  saveWorkbenchReportDraftOp,
  sshDownloadOp,
  startGitReviewOp,
} from '@aw/shared';

const CONFIRM_EACH_CALL = new Set([
  functionalTestApproveRevisionOp.id,
  functionalTestRepairOp.id,
  functionalTestRerunOp.id,
  startGitReviewOp.id,
  gitMergeWithAiOp.id,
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
  // 原稿是否经用户修订来自本轮实际取证，已允许写普通草稿也不能自动覆盖修订。
  if (operationId === saveWorkbenchReportDraftOp.id) return input.manuallyEdited === true;
  if (operationId === resolveInboxOp.id) return permissionResponseSchema.safeParse(input.response).success;
  if (operationId !== createTaskOp.id) return false;
  const { functionalTest, browserTest } = testScopes.parse(input);
  const target = (functionalTest ?? browserTest)?.target;
  return target !== undefined && !target.startsWith('/');
}

export function assistantOperationPolicy(contract: OperationContract, input: Record<string, unknown>) {
  if (contract.id === sshDownloadOp.id && input.workspaceId !== undefined)
    return { risk: OperationRisk.Critical, requiresGrant: false };
  if (contract.id === delegateConversationOp.id) {
    if (input.allowWrite === false) return { risk: OperationRisk.Read, requiresGrant: false };
    const source = delegationCallSchema.shape.delegationSource.parse(input.delegationSource);
    if (input.crossProject === true || (input.isolated === false && source?.workspaceId === null))
      return { risk: OperationRisk.Critical, requiresGrant: true };
    return { risk: contract.risk, requiresGrant: false };
  }
  // 旧的“总是允许”只覆盖旧主目录操作，不能拓展到工作区或从其他目录明确选定的目标。
  if (
    contract.risk === OperationRisk.Write &&
    contract.input.shape.checkout &&
    input.checkout !== undefined &&
    gitCheckoutSchema.parse(input.checkout).kind === GitCheckoutKind.Workspace
  )
    return { risk: OperationRisk.Critical, requiresGrant: false };
  if (
    contract.risk === OperationRisk.Write &&
    hasCodeSource(contract) &&
    (input.workspaceId !== undefined || input.main === true)
  )
    return { risk: OperationRisk.Critical, requiresGrant: false };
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
