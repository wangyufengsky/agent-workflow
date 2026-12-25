import type { SkillName } from '@aw/builtin';
import type { AssistantToolName, BuiltinSkillDTO, McpToolName, OperationContract } from '@aw/shared';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export type GuideTool = Pick<Tool, 'name' | 'description' | 'inputSchema'>;
export type GuideSkill = Pick<BuiltinSkillDTO, 'name' | 'description' | 'source' | 'assistantEnabled'>;

export type ToolGuideScope = {
  visible: ReadonlySet<string>;
  direct: ReadonlySet<string>;
  maxBytes: number;
  /** 手选方法空间不足时保留加载入口，不能把章节列表当作正文。 */
  preload?: boolean;
  /** 复合 Skill 可只迁移指定分组的章节。省略时包含全部可见的内置指南。 */
  skills?: ReadonlySet<string>;
};

export type GuideSearchResult = {
  items: Array<{ name: string; description: string }>;
  narrow?: true;
};

export type GuideDescription = {
  guide: string;
  tools: GuideTool[];
  direct?: string[];
  narrow?: true;
};

// 主会话只复用这几个执行端短名。两边的处理程序和参数仍来自各自的注册表。
export type GuideMember =
  | Pick<OperationContract, 'id'>
  | AssistantToolName
  | typeof McpToolName.Recall
  | typeof McpToolName.UserSkill
  | typeof McpToolName.SearchDesigns
  | typeof McpToolName.ReadDesignSection;

export type GuideDefinition = {
  name: string;
  description: string;
  /** 只参与检索，不写入常驻提示，也不授予执行权限。 */
  aliases: string;
  tools: readonly GuideMember[];
  /** 只在相应操作可见时说明方法，参数仍取运行时契约。 */
  tips?: readonly (readonly [GuideMember, string])[];
  /** 完整 Skill 额外用到的前置操作。普通分组维持唯一归属。 */
  support?: readonly GuideMember[];
  fields?: Readonly<Record<string, string>>;
  /** 原 SKILL.md 中的标题，去掉旧工具名。无标题正文只传 Skill 名。 */
  skill?: readonly [SkillName, ...string[]];
};

export type GuideGroup = Omit<GuideDefinition, 'tools' | 'tips' | 'support'> & {
  tools: GuideTool[];
  tips: ReadonlyMap<string, string>;
  support: readonly string[];
};
