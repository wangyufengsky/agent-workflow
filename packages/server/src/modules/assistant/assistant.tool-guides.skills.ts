import { ASSISTANT_SKILLS, SkillName } from '@aw/builtin';
import { MCP_ASSISTANT_TOOL_PREFIX, MCP_TOOL_PREFIX, McpToolName } from '@aw/shared';
import type { GuideGroup, GuideSkill, ToolGuideScope } from './assistant.tool-guides.types.ts';

const BUILTIN = new Set<string>(ASSISTANT_SKILLS);
const EXECUTION = new Set<string>(Object.values(McpToolName));

/** 章节名也是清单的一部分。改名时在构建目录时发现，避免向模型悄悄返回空白说明。 */
function sectionsOf({ source, name }: GuideSkill) {
  const body = source
    .replaceAll('\r\n', '\n')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .trim();
  if (!body) throw new Error(`Missing built-in guide body for ${name}`);
  const parts = new Map<string, string>();
  for (const section of body.split(/\n(?=#{1,2} )/)) {
    const heading = /^#{1,2} (.+)/.exec(section)?.[1] ?? '';
    const title = heading.split(/ \(?`agent-workflow-app_/)[0] ?? '';
    if (parts.has(title)) throw new Error(`Duplicate section in ${name}: ${title}`);
    parts.set(title, section.trim());
  }
  return parts;
}

function headings(group: GuideGroup) {
  return group.skill && group.skill.length > 1 ? group.skill.slice(1) : [''];
}

export function compileSkills(
  sources: readonly GuideSkill[],
  groups: readonly GuideGroup[],
  tools: ReadonlySet<string>,
) {
  const skills = new Map<string, Map<string, string>>();
  for (const source of sources) {
    if (!source.assistantEnabled) continue;
    const { name, description } = source;
    if (!BUILTIN.has(name) || !description.trim() || skills.has(name))
      throw new Error(`Invalid or duplicate built-in assistant guide: ${name}`);
    for (const [reference] of source.source.matchAll(/\bagent-workflow-app_\w+\b/g)) {
      const key = reference.slice(MCP_ASSISTANT_TOOL_PREFIX.length);
      if (!tools.has(key) && !key.endsWith('_')) throw new Error(`Unknown tool ${key} in ${name}`);
    }
    skills.set(name, sectionsOf(source));
  }
  for (const name of BUILTIN) {
    if (!groups.some((group) => group.skill?.[0] === name)) throw new Error(`Unlinked assistant guide: ${name}`);
  }
  for (const group of groups) {
    if (!group.skill) continue;
    const name = group.skill[0];
    if (!BUILTIN.has(name)) throw new Error(`Invalid assistant skill for ${group.name}`);
    const sections = skills.get(name);
    if (sections && headings(group).some((title) => !sections.has(title)))
      throw new Error(`Missing assistant section for ${group.name} in ${name}`);
  }
  return skills;
}

// 同一份原文也交给专业执行端。这里仅投影助手部分，不改动执行端协议和原文件。
function assistantSection(name: string, title: string, text: string) {
  if (name === SkillName.ImageAnalysis)
    return text.replace(/ For a task browser, .*$/m, '').replace(/ In a task, call .*?\. Set /, ' Set ');
  if (name === SkillName.DbReadonly) {
    if (title === 'Project designer') {
      return text
        .split('\n')
        .map((line) => {
          if (line.startsWith('##')) return '## Read-only queries';
          if (!line.startsWith('|')) return line.includes(MCP_TOOL_PREFIX) ? '' : line;
          const [, label, , assistant] = line.split('|');
          return `|${label}|${assistant}|`;
        })
        .join('\n');
    }
    return text.replace(/`agent-workflow_\w+` in a task, or /, '');
  }
  if (name === SkillName.DesignGitReview) {
    return text
      .replace(/^## Start a Git review.*$/m, '## Git review')
      .replace(/^For an explicitly requested presentation,.*$/m, '');
  }
  if (name === SkillName.AssistantCharts) return text.replace(/^- Fewer than three figures.*$/m, '');
  return text;
}

/** 检查旧全名、裸短名、角色专用工具、跨 Skill 引用。由可见集合决定是否保留整条说明。 */
function referenceAllowed(
  token: string,
  tools: ReadonlySet<string>,
  visible: ReadonlySet<string>,
  methods: ReadonlySet<string>,
) {
  if (token.startsWith(MCP_TOOL_PREFIX)) return false;
  if (token.startsWith(MCP_ASSISTANT_TOOL_PREFIX)) {
    const key = token.slice(MCP_ASSISTANT_TOOL_PREFIX.length);
    return tools.has(key) && visible.has(key);
  }
  if (token.startsWith('aw-')) return methods.has(token);
  const key = token.replaceAll('.', '_');
  return (!tools.has(key) && !EXECUTION.has(key)) || visible.has(key);
}

export function projectGuides(
  groups: GuideGroup[],
  sources: ReturnType<typeof compileSkills>,
  tools: ReadonlySet<string>,
  scope: ToolGuideScope,
) {
  const methods = new Map<string, GuideGroup[]>();
  for (const group of groups) {
    const name = group.skill?.[0];
    if (!name || !sources.has(name)) continue;
    if (scope.skills && !scope.skills.has(name) && !scope.skills.has(group.name)) continue;
    const list = methods.get(name) ?? [];
    list.push(group);
    methods.set(name, list);
  }
  const allowed = new Set(methods.keys());
  function safeText(text: string) {
    return text
      .split('\n')
      .filter((line) => {
        if (line.includes('_*')) return false;
        const names = line.match(/\b(?:aw-[\w-]+|[a-z][\w-]*[_.]\w+)\b/gi) ?? [];
        return names.every((token) => referenceAllowed(token, tools, scope.visible, allowed));
      })
      .join('\n')
      .replaceAll(MCP_ASSISTANT_TOOL_PREFIX, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  function method(name: string, selected: GuideGroup[]) {
    const enabled = methods.get(name)?.filter((group) => selected.includes(group)) ?? [];
    const titles = new Set(enabled.flatMap(headings));
    const parts = sources.get(name);
    if (!parts || !titles.size) return '';
    return [...parts]
      .filter(([title]) => titles.has(title))
      .map(([title, text]) => safeText(assistantSection(name, title, text)))
      .filter((text) => text && !/^#{1,2} [^\n]+$/.test(text))
      .join('\n\n');
  }
  return { methods, method, safeText };
}
