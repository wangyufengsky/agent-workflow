import {
  AppError,
  AssistantToolName,
  assistantToolName,
  DEVELOPMENT_AGENT_NAME,
  type DevelopmentAgentDTO,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  gitBranchesOp,
  gitChangeFileOp,
  gitChangesOp,
  gitCommitOp,
  gitCreateBranchOp,
  gitCreateCommitOp,
  gitDiffFileOp,
  gitDiffOp,
  gitFileOp,
  gitLogOp,
  gitPullOp,
  gitStageOp,
  gitStatusOp,
  gitSwitchBranchOp,
  gitTreeOp,
  gitUnstageOp,
  modelEfforts,
  OPENCODE_ASSISTANT_AGENT,
  type PermissionRule,
  type Settings,
  type SkillRef,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { assistantPermissionRules, developmentPermissionRules, developmentReadMcp } from '../opencode/index.ts';
import { scopedRules } from '../permissions/index.ts';
import type { SkillsService } from '../skills/index.ts';
import type { Conversation } from './assistant.repo.ts';

// 旧工作台的这些操作只认主目录。移交给工作树解析器前不能在隔离会话中代替当前目录执行。
const mainOnlyOperations = new Set(
  [
    gitStatusOp,
    gitBranchesOp,
    gitChangesOp,
    gitChangeFileOp,
    gitLogOp,
    gitCommitOp,
    gitDiffOp,
    gitDiffFileOp,
    gitTreeOp,
    gitFileOp,
    gitStageOp,
    gitUnstageOp,
    gitCreateCommitOp,
    gitPullOp,
    gitCreateBranchOp,
    gitSwitchBranchOp,
  ].map((op) => assistantToolName(op.id)),
);

export function mayCall(
  name: string,
  kind: DevelopmentWorkspaceKind | undefined,
  agent: DevelopmentAgentDTO | undefined,
) {
  if (kind === undefined) return name !== AssistantToolName.DelegateWork;
  if (!agent) return false;
  if (agent.role !== DevelopmentRole.Build) return developmentReadMcp.some((tool) => tool === name);
  return kind !== DevelopmentWorkspaceKind.Isolated || !mainOnlyOperations.has(name);
}

export function agentName(agent: DevelopmentAgentDTO | undefined) {
  return agent ? DEVELOPMENT_AGENT_NAME[agent.role] : OPENCODE_ASSISTANT_AGENT;
}

export function turnPermissions(agent: DevelopmentAgentDTO | undefined, external: PermissionRule[]) {
  return agent ? [...developmentPermissionRules(agent.role), ...external] : scopedRules(assistantPermissionRules());
}

export function selectModel(c: Conversation, agent: DevelopmentAgentDTO | undefined, defaults: Settings) {
  const preference = c.model === null ? agent?.modelPreference : { model: c.model, variant: c.variant };
  return {
    model: preference?.model ?? defaults['ai.defaultModel'],
    efforts: preference ? [preference] : modelEfforts(defaults),
  };
}

/** 只在用户发送时固定键、版本与资源。应用唤醒不能重新从库里推断用户曾选择什么。 */
export function selectUserSkills(
  library: SkillsService,
  projectId: string | null,
  ids: string[],
  prior: SkillRef[] = [],
) {
  const carry = prior.filter((ref) => !ids.includes(ref.id));
  const pinned = library.resumeSelected(carry, projectId);
  if (pinned.length !== carry.length)
    throw new AppError(ErrorCode.SkillAssistantDisabled, 'A selected skill is no longer available');
  const selected = [...pinned, ...library.selected(ids, projectId)];
  const automatic = library.automatic(projectId).filter((item) => !selected.some((skill) => skill.id === item.id));
  return { selected, available: [...selected, ...automatic] };
}

export function confirmedSkillRefs(history: readonly TranscriptEntry[], confirmationId: string) {
  const latest = history.findLast((entry) => entry.kind === TranscriptEntryKind.UserMessage);
  if (!latest?.data.skills) return [];
  const card = history.findLast(
    (entry) => entry.kind === TranscriptEntryKind.Confirmation && entry.data.confirmationId === confirmationId,
  );
  return card?.kind === TranscriptEntryKind.Confirmation && card.sourceSeq === latest.seq ? latest.data.skills : [];
}
