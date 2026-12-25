import { ASSISTANT_SKILLS } from '@aw/builtin';
import {
  AppError,
  AssistantToolName,
  assistantToolName,
  ErrorCode,
  listProjectsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
} from '@aw/shared';
import { APP_GUIDES } from './assistant.tool-guides.app.ts';
import { CODE_GUIDES } from './assistant.tool-guides.code.ts';
import { DOCUMENTS_GUIDES } from './assistant.tool-guides.documents.ts';
import { presentGuide, presentMatches } from './assistant.tool-guides.present.ts';
import { compileSkills, projectGuides } from './assistant.tool-guides.skills.ts';
import { TASKS_GUIDES } from './assistant.tool-guides.tasks.ts';
import type {
  GuideDescription,
  GuideGroup,
  GuideMember,
  GuideSearchResult,
  GuideSkill,
  GuideTool,
  ToolGuideScope,
} from './assistant.tool-guides.types.ts';
import { WORKBENCH_GUIDES } from './assistant.tool-guides.workbench.ts';

export type { GuideDescription, GuideSearchResult, ToolGuideScope } from './assistant.tool-guides.types.ts';

/** 单次目录回复的上限。整组超出时只给入口，每项定义仍必须能按短名取回。 */
export const TOOL_GUIDE_MAX_BYTES = 32 * 1024;

const DEFINITIONS = [...CODE_GUIDES, ...TASKS_GUIDES, ...DOCUMENTS_GUIDES, ...APP_GUIDES, ...WORKBENCH_GUIDES];

function nameOf(member: GuideMember) {
  return typeof member === 'string' ? member : assistantToolName(member.id);
}

/** 选择器与发送前检查使用目录中的真实成员，不再维护第二份角色分配表。 */
export function builtinGuideNames(allowed: (name: string) => boolean) {
  return ASSISTANT_SKILLS.filter((name) =>
    DEFINITIONS.some((group) => group.skill?.[0] === name && group.tools.some((tool) => allowed(nameOf(tool)))),
  );
}

/** 这些高频、会话生命周期及原生关联工具保留直接入口。旧委派仅兼容已发出的原生请求。 */
const direct = new Set<string>([
  AssistantToolName.SessionSpawn,
  AssistantToolName.ListRelatedWork,
  AssistantToolName.SessionList,
  AssistantToolName.SessionSend,
  AssistantToolName.SessionRead,
  AssistantToolName.SessionWait,
  AssistantToolName.SessionWaitCancel,
  AssistantToolName.SuggestDevelopment,
  assistantToolName(listProjectsOp.id),
  AssistantToolName.ReadAttachment,
  McpToolName.Recall,
  McpToolName.UserSkill,
]);
const deferred = new Set(
  DEFINITIONS.flatMap((group) => group.tools.map(nameOf)).filter(
    (name) => name !== AssistantToolName.DelegateWork && !direct.has(name),
  ),
);
export const isDeferred = (name: string) => deferred.has(name);

function linkTools(tools: readonly GuideTool[]) {
  const byName = new Map<string, GuideTool>();
  const keys = new Set<string>(ASSISTANT_SKILLS);
  for (const tool of tools) {
    const key = tool.name.toLowerCase();
    if (!key.trim() || !tool.description?.trim() || keys.has(key))
      throw new Error(`Invalid or duplicate application tool: ${tool.name}`);
    keys.add(key);
    byName.set(tool.name, tool);
  }
  const covered = new Set<string>();
  const groups = DEFINITIONS.map((group): GuideGroup => {
    const key = group.name.toLowerCase();
    if (keys.has(key) || !key || !group.description.trim() || !group.tools.length)
      throw new Error(`Invalid or duplicate application guide: ${group.name}`);
    keys.add(key);
    const members = group.tools.map((member) => {
      const name = nameOf(member);
      const tool = byName.get(name);
      if (!tool || covered.has(name)) throw new Error(`Invalid or duplicate reference to ${name} in ${group.name}`);
      covered.add(name);
      return tool;
    });
    const tips = new Map<string, string>();
    for (const [member, advice] of group.tips ?? []) {
      const name = nameOf(member);
      if (!members.some((tool) => tool.name === name) || !advice.trim() || tips.has(name))
        throw new Error(`Invalid instructions for ${name} in ${group.name}`);
      tips.set(name, advice);
    }
    const support = (group.support ?? []).map(nameOf);
    if (support.length && (!group.skill || support.some((name) => !byName.has(name))))
      throw new Error(`Invalid Skill operation in ${group.name}`);
    return { ...group, tools: members, tips, support };
  });
  for (const name of byName.keys()) if (!covered.has(name)) throw new Error(`Application tool has no guide: ${name}`);
  return { groups, covered };
}

type Topic = {
  name: string;
  description: string;
  groups: GuideGroup[];
  skill?: string;
  tool?: GuideTool;
};

function score(group: GuideGroup, query: string) {
  const words = new Set(query.match(/[a-z0-9]+/g));
  const fragments = query.match(/\p{Script=Han}{2,}/gu) ?? [];
  const keywords = new Set(
    [group.name.replaceAll('-', ' '), group.aliases, group.description]
      .join(' ')
      .toLowerCase()
      .match(/[a-z0-9\p{Script=Han}]+/gu),
  );
  let rank = 0;
  for (const word of keywords) {
    if (word.length < 2) continue;
    if (/^[a-z0-9]+$/.test(word)) {
      if (
        words.has(word) &&
        !['in', 'or', 'for', 'the', 'and', 'to', 'at', 'an', 'its', 'of', 'on', 'with'].includes(word)
      )
        rank += 3;
    } else if (query.includes(word)) rank += word.length;
    else if (fragments.some((fragment) => word.includes(fragment))) rank++;
  }
  return rank;
}

function select(query: string, groups: GuideGroup[], projection: ReturnType<typeof projectGuides>): Topic[] {
  const key = query.trim().toLowerCase();
  const groupTopic = (group: GuideGroup): Topic => ({
    name: group.name,
    description: group.description,
    groups: [group],
  });
  if (!key) return groups.map(groupTopic);
  for (const group of groups) {
    if (group.name === key) return [groupTopic(group)];
    const tool = group.tools.find((tool) => {
      const name = tool.name.toLowerCase();
      return name === key || MCP_ASSISTANT_TOOL_PREFIX + name === key;
    });
    if (tool)
      return [
        {
          name: tool.name,
          description: projection.safeText(tool.description?.split(/(?<=[.!?]) /)[0] ?? '') || group.description,
          groups: [group],
          tool,
        },
      ];
  }
  const skillTopic = (name: string, linked: GuideGroup[]): Topic => ({
    name,
    description: linked.map((group) => group.description).join(' / '),
    groups: linked,
    skill: name,
  });
  const exact = projection.methods.get(key);
  if (exact) return [skillTopic(key, exact)];
  // 隐藏、拼错、其他通道的完整标识都不降级到相似能力。
  if (/^[a-z0-9]+[_.-][\w.*-]+$/i.test(key)) return [];
  const ranked = groups
    .map((group) => ({ group, rank: score(group, key) }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank)
    .map(({ group }) => group);
  const related = [...projection.methods].filter(([, linked]) => linked.some((group) => ranked.includes(group)));
  return [...ranked.map(groupTopic), ...related.map(([name, linked]) => skillTopic(name, linked))];
}

// 查询完整方法才补充跨组前置操作。仍使用当前投影中的注册定义，按操作去重。
function withSupport(primary: GuideGroup[], visible: GuideGroup[]) {
  const needed = new Set(primary.flatMap((group) => group.support));
  if (!needed.size) return primary;
  const extra = visible
    .filter((group) => !primary.includes(group))
    .map((group) => ({ ...group, tools: group.tools.filter((tool) => needed.has(tool.name)) }))
    .filter((group) => group.tools.length);
  return [...primary, ...extra];
}

function unavailable(): never {
  throw new AppError(ErrorCode.McpToolNotAllowed, 'Application tool or guide is unavailable');
}

/** 只接收原注册表的公开定义和内置文档。每次查询都用调用现场的可见集合，无执行入口或跨轮权限缓存。 */
export function createToolGuides(tools: readonly GuideTool[], skills: readonly GuideSkill[]) {
  const { groups, covered } = linkTools(tools);
  const sources = compileSkills(skills, groups, covered);
  function find(query: string, scope: ToolGuideScope) {
    const visible = groups
      .map((group) => {
        const tools = group.tools.filter((tool) => scope.visible.has(tool.name));
        if (tools.length === group.tools.length) return group;
        // 部分可见时，原组说明也可能提到无权限的操作，例如只有项目列表时仍提示新建。
        return { ...group, tools, description: tools.map((tool) => tool.name).join(', ') };
      })
      .filter((group) => group.tools.length);
    const projection = projectGuides(visible, sources, covered, scope);
    return { topics: select(query, visible, projection), visible, ...projection };
  }
  return {
    coverage: () => [...covered].sort(),
    search(query: string, scope: ToolGuideScope): GuideSearchResult {
      const { topics } = find(query, scope);
      return presentMatches(
        topics.map(({ name, description }) => ({ name, description })),
        !query.trim(),
        scope.maxBytes,
      );
    },
    describe(query: string, scope: ToolGuideScope): GuideDescription {
      if (!query.trim()) return unavailable();
      const { topics, method, safeText, visible } = find(query, scope);
      const topic = topics[0];
      if (!topic) return unavailable();
      const skill = topic.skill ?? topic.groups[0]?.skill?.[0];
      const body = skill && !topic.tool ? method(skill, topic.groups) : '';
      const groups = topic.skill ? withSupport(topic.groups, visible) : topic.groups;
      return presentGuide(groups, topic.tool, body, safeText, scope);
    },
  };
}
