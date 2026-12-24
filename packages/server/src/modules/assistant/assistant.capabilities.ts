import {
  AppError,
  AssistantToolName,
  DEVELOPMENT_AGENT_NAME,
  type DevelopmentAgentDTO,
  DevelopmentRole,
  type DevelopmentWorkspaceKind,
  ErrorCode,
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

export function roleMayCall(name: string, role: DevelopmentRole) {
  return role === DevelopmentRole.Build || developmentReadMcp.some((tool) => tool === name);
}

export function mayUseSkill(skill: SkillRef, agent: DevelopmentAgentDTO | undefined) {
  return !skill.id.startsWith('builtin:') || !agent || agent.builtinSkillNames?.includes(skill.name) === true;
}

export function mayCall(
  name: string,
  kind: DevelopmentWorkspaceKind | undefined,
  agent: DevelopmentAgentDTO | undefined,
) {
  if (kind === undefined) return name !== AssistantToolName.DelegateWork;
  return agent !== undefined && roleMayCall(name, agent.role);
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
