import {
  AppError,
  AssistantToolName,
  assistantToolName,
  DEVELOPMENT_AGENT_NAME,
  type DevelopmentAgentDTO,
  DevelopmentRole,
  type DevelopmentWorkspaceKind,
  ErrorCode,
  hostSkillId,
  hostSkillName,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  modelEfforts,
  OPENCODE_ASSISTANT_AGENT,
  type PermissionRule,
  type Settings,
  type SkillRef,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { DatabasesService } from '../databases/index.ts';
import { assistantPermissionRules, developmentPermissionRules, lastToolRule } from '../opencode/index.ts';
import { scopedRules } from '../permissions/index.ts';
import type { SkillsService } from '../skills/index.ts';
import { jobFor } from './assistant.collaboration-scope.ts';
import { delegatedTargets } from './assistant.delegated-catalog.ts';
import type { Conversation } from './assistant.repo.ts';
import { builtinGuideNames } from './assistant.tool-guides.ts';

// 目录、指南和调用按原生角色配置的最后一条匹配规则判断，包含通配授权之后的单项例外。
const roleRules = new Map(Object.values(DevelopmentRole).map((role) => [role, developmentPermissionRules(role)]));
export function roleMayCall(name: string, role: DevelopmentRole) {
  return lastToolRule(roleRules.get(role) ?? [], MCP_ASSISTANT_TOOL_PREFIX + name)?.action === 'allow';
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

const outsideDelegation = new Set(
  [...delegatedTargets].filter(([, target]) => target === 'outside').map(([id]) => assistantToolName(id)),
);

outsideDelegation.add(AssistantToolName.SessionWaitFor);

// 只缓存固定的角色规则和委派上限。是否属于委派由每次请求的会话记录确定。
const delegatedSkills = new Map(
  Object.values(DevelopmentRole).map((role) => [
    role,
    builtinGuideNames((name) => !outsideDelegation.has(name) && roleMayCall(name, role)),
  ]),
);

export function agentForScope(agent: DevelopmentAgentDTO | undefined, delegated: boolean) {
  return agent && delegated ? { ...agent, builtinSkillNames: delegatedSkills.get(agent.role) ?? [] } : agent;
}

/** 创建及排队后启动时都按子会话范围复核。缺少任一指定版本就中止整项委派。 */
export function checkDelegatedSkills<T extends SkillRef>(
  agent: DevelopmentAgentDTO | undefined,
  refs: SkillRef[],
  selected: T[],
) {
  const scoped = agentForScope(agent, true);
  if (!scoped || selected.length !== refs.length || selected.some((skill) => !mayUseSkill(skill, scoped)))
    throw new AppError(ErrorCode.SkillAssistantDisabled, 'A requested skill is unavailable in the child session');
  return selected;
}

/** 这里只裁掉当前会话必然无法使用的操作。可显式指定别的项目、对象或申请确认的操作仍按业务参数授权。 */
export function conversationToolScope(
  { db, databases }: { db: DbExecutor; databases: Pick<DatabasesService, 'linkedIds'> },
  { id, projectId }: Conversation,
  kind?: DevelopmentWorkspaceKind,
  agent?: DevelopmentAgentDTO,
) {
  // 一次发现会枚举整个目录。仅遇到相关操作时获取本次委派范围，不跨请求保留。
  let delegated: boolean | undefined;
  return (name: string) => {
    if (!mayCall(name, kind, agent)) return false;
    if (outsideDelegation.has(name)) {
      delegated ??= !!jobFor(db, id);
      return !delegated;
    }
    if (name === McpToolName.SearchDesigns || name === McpToolName.ReadDesignSection) return projectId !== null;
    if (name === AssistantToolName.InvestigateDatabase)
      return projectId !== null && databases.linkedIds(projectId).length > 0;
    return true;
  };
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
  hostNames: string[] = [],
) {
  // 工具按名称调用。曾选的版本可能已改名，原名又被另一个包使用。
  // 本轮明确选择优先，其次才是原方案的版本，自动候选不能替代任何手选包。
  const selectedNow = library.selected(ids, projectId);
  const overlaps = (ref: SkillRef, selected: SkillRef[]) =>
    selected.some((item) => item.id === ref.id || item.name === ref.name);
  const live = hostNames.map((name) => ({ id: hostSkillId(name), name, version: 0 }));
  const names = new Set(selectedNow.map((skill) => skill.name));
  for (const { name } of live) {
    if (names.has(name)) throw new AppError(ErrorCode.SkillNameTaken, 'Choose one source per skill name', { name });
    names.add(name);
  }
  // 方案转开发只携带固定版本，不把原目录的活引用按名字带进新项目。
  const carry = prior.filter((ref) => !hostSkillName(ref.id) && !overlaps(ref, [...selectedNow, ...live]));
  const pinned = library.resumeSelected(carry, projectId);
  if (pinned.length !== carry.length)
    throw new AppError(ErrorCode.SkillAssistantDisabled, 'A selected skill is no longer available');
  const selected = [...pinned, ...selectedNow, ...live];
  const automatic = library.automatic(projectId).filter((item) => !overlaps(item, selected));
  return { selected, available: [...pinned, ...selectedNow, ...automatic] };
}
