import { FUNCTIONAL_TEST_WORKFLOW_KEY, SessionAgent } from '@aw/shared';

/**
 * Skills in `packages/builtin/skills/<name>/SKILL.md` (41), by name. opencode reads them from the directory the
 * backend puts into `skills.paths` (D206); which agent sees which one is decided in the opencode configuration (D207).
 */
export const SkillName = {
  DesignAnalysis: 'aw-design-analysis',
  DesignGitReview: 'aw-design-git-review',
  /** The assistant finds out why a task failed or is stuck and what to do next (41 §5.1). */
  TaskDiagnosis: 'aw-task-diagnosis',
  /** The assistant writes the requirement of a task, batch, scheduled task or initiative (41 §5.1). */
  TaskRequirement: 'aw-task-requirement',
  /** The assistant sets up scheduled tasks and batches (41 §5.1). */
  RecurringWork: 'aw-recurring-work',
  /** The assistant writes and changes Word and Excel files (41 §5.1). */
  OfficeDocs: 'aw-office-docs',
  /** The assistant draws charts and flowcharts (41 §5.1, moved from its prompt). */
  AssistantCharts: 'aw-assistant-charts',
  /** The assistant starts and reads page previews and reads websites (41 §5.1, moved from its prompt). */
  AssistantPreview: 'aw-assistant-preview',
  AssistantMemory: 'aw-assistant-memory',
  /** Read-only investigation of project databases, for task sessions, the researcher and the assistant (41 §5.2). */
  DbReadonly: 'aw-db-readonly',
  /** Working when downloads and installs fail on an intranet machine (41 §5.2). */
  OfflineNetwork: 'aw-offline-network',
  /** Resolving the merge conflicts a conflict step is given (41 §5.2). */
  MergeConflicts: 'aw-merge-conflicts',
  /** Checking pages in the task's preview and reading linked websites, for task sessions (41 §5.3, moved from prompts). */
  PageCheck: 'aw-page-check',
  ImageAnalysis: 'aw-image-analysis',
  /** Evidence and findings for task reviews and Git workbench code reviews (41 §13). */
  CodeReview: 'aw-code-review',
  ArtifactRevision: 'aw-artifact-revision',
  FunctionalTesting: 'aw-functional-testing',
  TaskDelivery: 'aw-task-delivery',
  SubmitResult: 'aw-submit-result',
  BackendDevelopment: 'aw-backend-development',
  FrontendDevelopment: 'aw-frontend-development',
  /** Personal workbench: journals, todos, notes, activity aggregation, and daily/weekly reports (58). */
  Workbench: 'aw-workbench',
  RemoteOperations: 'aw-remote-operations',
} as const;
export type SkillName = (typeof SkillName)[keyof typeof SkillName];

/** A skill is one `SKILL.md` and nothing else (D209). */
export const SKILL_FILE = 'SKILL.md';
export const SKILL_MAX_BYTES = 8 * 1024;
/** The description is listed in every session the skill is given to (41 §6.1). */
export const SKILL_DESCRIPTION_MAX = 400;
/** Skills one agent may be given (D212). */
export const AGENT_SKILLS_MAX = 9;
export const ASSISTANT_SKILLS_MAX = 13;

/**
 * 内置 Skill 的分配表，同时用于原生 Skill 白名单和管理页。
 */
export const AGENT_SKILLS: Record<SessionAgent, SkillName[]> = {
  [SessionAgent.Planner]: [
    SkillName.SubmitResult,
    SkillName.DbReadonly,
    SkillName.OfflineNetwork,
    SkillName.PageCheck,
    SkillName.ImageAnalysis,
  ],
  [SessionAgent.Executor]: [
    SkillName.SubmitResult,
    SkillName.DbReadonly,
    SkillName.OfflineNetwork,
    SkillName.MergeConflicts,
    SkillName.PageCheck,
    SkillName.ImageAnalysis,
    SkillName.ArtifactRevision,
    SkillName.BackendDevelopment,
    SkillName.FrontendDevelopment,
  ],
  [SessionAgent.Reviewer]: [
    SkillName.SubmitResult,
    SkillName.DbReadonly,
    SkillName.PageCheck,
    SkillName.CodeReview,
    SkillName.ImageAnalysis,
  ],
  [SessionAgent.DatabaseAnalyst]: [SkillName.DbReadonly, SkillName.SubmitResult],
  [SessionAgent.Researcher]: [SkillName.DbReadonly],
  [SessionAgent.SlidesWriter]: [],
  [SessionAgent.Designer]: [SkillName.DesignAnalysis],
  [SessionAgent.CodeReviewer]: [SkillName.CodeReview, SkillName.ImageAnalysis],
  [SessionAgent.Delegate]: [],
};
/** 工作流专属会话用这份列表替代执行者的默认分配。 */
export const WORKFLOW_SKILLS: Record<typeof FUNCTIONAL_TEST_WORKFLOW_KEY, SkillName[]> = {
  [FUNCTIONAL_TEST_WORKFLOW_KEY]: [
    SkillName.FunctionalTesting,
    SkillName.SubmitResult,
    SkillName.PageCheck,
    SkillName.ImageAnalysis,
  ],
};

export const ASSISTANT_SKILLS: SkillName[] = [
  SkillName.TaskRequirement,
  SkillName.TaskDiagnosis,
  SkillName.RecurringWork,
  SkillName.OfficeDocs,
  SkillName.AssistantCharts,
  SkillName.AssistantPreview,
  SkillName.ImageAnalysis,
  SkillName.AssistantMemory,
  SkillName.DbReadonly,
  SkillName.TaskDelivery,
  SkillName.DesignGitReview,
  SkillName.Workbench,
  SkillName.RemoteOperations,
];

/** 内置 Skill 约定用单行描述，含冒号加空格的值用 JSON 双引号包裹。 */
export function builtinSkillHeader(text: string): Record<string, string> {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
  if (block === undefined) throw new Error('SKILL.md has no YAML header');
  return Object.fromEntries(
    block.split('\n').map((line) => {
      const colon = line.indexOf(': ');
      const value = line.slice(colon + 2);
      return [line.slice(0, colon), value.startsWith('"') ? JSON.parse(value) : value];
    }),
  );
}
