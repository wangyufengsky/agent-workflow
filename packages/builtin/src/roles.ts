import {
  APPROVER_ROLE_KEY,
  CONTEXT_MANAGER_ROLE_KEY,
  IMAGE_PROCESSOR_ROLE_KEY,
  KNOWLEDGE_MANAGER_ROLE_KEY,
  RoleBaseAgent,
} from '@aw/shared';

/** Built-in role (13 §2); its prompt is `prompts/roles/<key>.md`. */
export type BuiltinRole = { key: string; name: string; baseAgent: RoleBaseAgent; description: string };

export const BuiltinRoleKey = {
  Planner: 'planner',
  Developer: 'developer',
  Tester: 'tester',
  Reviewer: 'reviewer',
  DocumentProcessor: 'document_processor',
  ContextManager: CONTEXT_MANAGER_ROLE_KEY,
  KnowledgeManager: KNOWLEDGE_MANAGER_ROLE_KEY,
  ImageProcessor: IMAGE_PROCESSOR_ROLE_KEY,
  Approver: APPROVER_ROLE_KEY,
  DatabaseAnalyst: 'database_analyst',
} as const;
export type BuiltinRoleKey = (typeof BuiltinRoleKey)[keyof typeof BuiltinRoleKey];

export const BUILTIN_ROLES: readonly BuiltinRole[] = [
  {
    key: BuiltinRoleKey.Planner,
    name: '规划师',
    baseAgent: RoleBaseAgent.Planner,
    description: '先读代码再规划，把需求拆成可以独立完成并验证的步骤',
  },
  {
    key: BuiltinRoleKey.Developer,
    name: '开发工程师',
    baseAgent: RoleBaseAgent.Executor,
    description: '按仓库现有风格做最小必要的改动，找根因不兜底，改完自己跑测试',
  },
  {
    key: BuiltinRoleKey.Tester,
    name: '测试工程师',
    baseAgent: RoleBaseAgent.Executor,
    description: '编写验证行为的测试，不写冗余与脆弱的测试，运行检查并报告发现的缺陷',
  },
  {
    key: BuiltinRoleKey.DocumentProcessor,
    name: '文档处理员',
    baseAgent: RoleBaseAgent.Executor,
    description: '读取和整理资料，编写报告，按反馈修改 Word、Excel 或文本并核对新版本',
  },
  {
    key: BuiltinRoleKey.ContextManager,
    name: '上下文管理员',
    baseAgent: RoleBaseAgent.Reviewer,
    description: '理解长对话并生成结构化交接摘要，保留目标、约束、关键进展与未完成事项',
  },
  {
    key: BuiltinRoleKey.KnowledgeManager,
    name: '知识管理员',
    baseAgent: RoleBaseAgent.Reviewer,
    description: '检索并核验项目代码、文档、设计与数据库，生成带精准溯源引用的知识问答回复',
  },
  {
    key: BuiltinRoleKey.ImageProcessor,
    name: '图像处理员',
    baseAgent: RoleBaseAgent.Executor,
    description: '读取图像与截图，提取可见文字、布局和异常，标出不确定的细节',
  },
  {
    key: BuiltinRoleKey.DatabaseAnalyst,
    name: '数据库分析员',
    baseAgent: RoleBaseAgent.DatabaseAnalyst,
    description: '只读调查项目绑定的数据库，记录查询证据和局限，并提交脱敏结论',
  },
  {
    key: BuiltinRoleKey.Reviewer,
    name: '评审员',
    baseAgent: RoleBaseAgent.Reviewer,
    description: '对照需求与步骤指令评审改动，只报真实问题并给出位置与严重程度',
  },
  {
    key: BuiltinRoleKey.Approver,
    name: '审批员',
    description: '核对当前请求、用户授权和操作的实际影响。只返回本次审批结论。',
    baseAgent: RoleBaseAgent.Reviewer,
  },
];
