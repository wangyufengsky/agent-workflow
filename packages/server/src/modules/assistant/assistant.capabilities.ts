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
  // 工具按名称调用。曾选的版本可能已改名，原名又被另一个包使用。
  // 本轮明确选择优先，其次才是原方案的版本，自动候选不能替代任何手选包。
  const selectedNow = library.selected(ids, projectId);
  const overlaps = (ref: SkillRef, selected: SkillRef[]) =>
    selected.some((item) => item.id === ref.id || item.name === ref.name);
  const carry = prior.filter((ref) => !overlaps(ref, selectedNow));
  const pinned = library.resumeSelected(carry, projectId);
  if (pinned.length !== carry.length)
    throw new AppError(ErrorCode.SkillAssistantDisabled, 'A selected skill is no longer available');
  const selected = [...pinned, ...selectedNow];
  const automatic = library.automatic(projectId).filter((item) => !overlaps(item, selected));
  return { selected, available: [...selected, ...automatic] };
}
