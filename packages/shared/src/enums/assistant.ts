import { z } from 'zod';
import { EXCEL_TOOL } from '../constants/excel.ts';

/** `assistant_confirmations.status` (09 §10): a write or critical call waits for the user (15 §4). */
export const AssistantConfirmationStatus = {
  Pending: 'pending',
  Confirmed: 'confirmed',
  Cancelled: 'cancelled',
} as const;
export type AssistantConfirmationStatus =
  (typeof AssistantConfirmationStatus)[keyof typeof AssistantConfirmationStatus];
export const assistantConfirmationStatusSchema = z.enum(AssistantConfirmationStatus);

/** 一次助手消息的执行结果；不把中断或用量缺失当作正常完成。 */
export const AssistantTurnStatus = {
  Running: 'running',
  Completed: 'completed',
  Aborted: 'aborted',
  Failed: 'failed',
  Interrupted: 'interrupted',
  TimedOut: 'timed_out',
} as const;
export type AssistantTurnStatus = (typeof AssistantTurnStatus)[keyof typeof AssistantTurnStatus];
export const assistantTurnStatusSchema = z.enum(AssistantTurnStatus);

export const AssistantTurnEvent = {
  Idle: 'idle',
  Abort: 'abort',
  Error: 'error',
  RuntimeLost: 'runtime_lost',
  BackendRestart: 'backend_restart',
  Timeout: 'timeout',
} as const;
export type AssistantTurnEvent = (typeof AssistantTurnEvent)[keyof typeof AssistantTurnEvent];
export const assistantTurnEventSchema = z.enum(AssistantTurnEvent);

/** How opencode reports an MCP server the user configured (15 §2, 28 §4), as its `mcp.status` names it. */
export const ExternalMcpStatus = {
  Connected: 'connected',
  Disabled: 'disabled',
  Failed: 'failed',
  NeedsAuth: 'needs_auth',
  NeedsClientRegistration: 'needs_client_registration',
} as const;
export type ExternalMcpStatus = (typeof ExternalMcpStatus)[keyof typeof ExternalMcpStatus];
export const externalMcpStatusSchema = z.enum(ExternalMcpStatus);

/** Transport type for an app-managed external MCP server. */
export const ExternalMcpTransport = {
  Local: 'local',
  Remote: 'remote',
} as const;
export type ExternalMcpTransport = (typeof ExternalMcpTransport)[keyof typeof ExternalMcpTransport];
export const externalMcpTransportSchema = z.enum(ExternalMcpTransport);

/** Where a zero-AI memory candidate was extracted from. */
export const MemoryCandidateSourceKind = {
  TaskReview: 'task_review',
  TaskRetry: 'task_retry',
  GitReview: 'git_review',
} as const;
export type MemoryCandidateSourceKind = (typeof MemoryCandidateSourceKind)[keyof typeof MemoryCandidateSourceKind];
export const memoryCandidateSourceKindSchema = z.enum(MemoryCandidateSourceKind);

/** Review status of an extracted project memory candidate. */
export const MemoryCandidateStatus = {
  Pending: 'pending',
  Accepted: 'accepted',
  Dismissed: 'dismissed',
} as const;
export type MemoryCandidateStatus = (typeof MemoryCandidateStatus)[keyof typeof MemoryCandidateStatus];
export const memoryCandidateStatusSchema = z.enum(MemoryCandidateStatus);

export const SessionWaitStatus = { Pending: 'pending', Fired: 'fired', Cancelled: 'cancelled' } as const;
export type SessionWaitStatus = (typeof SessionWaitStatus)[keyof typeof SessionWaitStatus];

export const SessionScheduleKind = { Once: 'once', Interval: 'interval', Cron: 'cron' } as const;
export type SessionScheduleKind = (typeof SessionScheduleKind)[keyof typeof SessionScheduleKind];

export const SessionScheduleStatus = { Active: 'active', Paused: 'paused', Completed: 'completed' } as const;
export type SessionScheduleStatus = (typeof SessionScheduleStatus)[keyof typeof SessionScheduleStatus];

/** Assistant-only MCP tools (15 §3); the other assistant tools come from the operation registry. */
export const AssistantToolName = {
  GetCurrentTime: 'get_current_time',
  DelegateWork: 'delegate_work',
  SessionSpawn: 'session_spawn',
  SessionList: 'session_list',
  SessionSend: 'session_send',
  SessionRead: 'session_read',
  ListRelatedWork: 'list_related_work',
  SessionWaitFor: 'session_wait_for',
  SessionWait: 'session_wait',
  SessionWaitCancel: 'session_wait_cancel',
  SessionScheduleCreate: 'session_schedule_create',
  SessionScheduleManage: 'session_schedule_manage',
  GetAppStatus: 'get_app_status',
  OpenPage: 'open_page',
  OpenForm: 'open_form',
  ListFiles: 'list_files',
  RevealFile: 'reveal_file',
  /** More of a file the user attached in this conversation (30 §3.2). */
  ReadAttachment: 'read_attachment',
  AnalyzeImage: 'analyze_image',
  ProcessDocument: 'process_document',
  InvestigateDatabase: 'investigate_database',
  /** Rows of an Excel attachment (39 §6.2). */
  ReadSheet: 'read_sheet',
  /** Filtered, grouped or totalled rows of an Excel attachment (39 §6.2). */
  QuerySheet: 'query_sheet',
  /** A new Word / Excel file in the conversation's files directory (39 §7.2). */
  CreateDocx: 'create_docx',
  CreateXlsx: 'create_xlsx',
  /** A changed copy of a workbook, or a Word document rewritten with its source's styles (39 §7.2). */
  EditXlsx: 'edit_xlsx',
  RunExcelScript: EXCEL_TOOL,
  ReviseDocx: 'revise_docx',
  OpenBrowser: 'browser_open',
  ReadBrowser: 'browser_read',
  ScreenshotBrowser: 'browser_screenshot',
  BrowserTabs: 'browser_tabs',
  /** A bar, line or pie chart in the conversation (35 §3.1). */
  SuggestDevelopment: 'suggest_development',
  ShowChart: 'show_chart',
  /** A flowchart in the conversation (35 §3.2). */
  ShowFlowchart: 'show_flowchart',
  /** Export a finished PPT the way its「导出」buttons do (28 §4). */
  ExportDeck: 'export_deck',
} as const;
export type AssistantToolName = (typeof AssistantToolName)[keyof typeof AssistantToolName];

/** Pages the assistant knows the user is on and can open (14 §1); the renderer maps each to its route. */
export const AssistantPage = {
  Home: 'home',
  Desktop: 'desktop',
  Tasks: 'tasks',
  Task: 'task',
  /** The task page's preview tab (29 §2.6, §8.1): the user's own preview of the task. */
  TaskPreview: 'task_preview',
  Node: 'node',
  Inbox: 'inbox',
  Projects: 'projects',
  Project: 'project',
  Skills: 'skills',
  Memory: 'assistant_memory',
  Settings: 'settings',
  Git: 'git',
  GitProject: 'git_project',
  /** One AI review of the Git workbench (27 §4); its address leads to where the console shows it. */
  GitReview: 'git_review',
  Workflows: 'workflows',
  Workflow: 'workflow',
  Roles: 'roles',
  Databases: 'databases',
  Tools: 'tools',
  Runtime: 'runtime',
  Knowledge: 'knowledge',
  KnowledgeConversation: 'knowledge_conversation',
  KnowledgeHistory: 'knowledge_history',
  Insights: 'insights',
  /** The team page of a project and one member of it (33 §5). */
  Team: 'team',
  TeamMember: 'team_member',
  /** PPT (23 §2): the list and one PPT's workspace. */
  Ppt: 'ppt',
  PptNew: 'ppt_new',
  PptDeck: 'ppt_deck',
  Designs: 'designs',
  DesignNew: 'design_new',
  DesignWorkbench: 'design_workbench',
  /** Batches (20), scheduled tasks (22) and the environment checks (14 §3.1a), D111. */
  Batches: 'batches',
  BatchNew: 'batch_new',
  Batch: 'batch',
  Schedules: 'schedules',
  ScheduleNew: 'schedule_new',
  Schedule: 'schedule',
  ScheduleEdit: 'schedule_edit',
  Environment: 'environment',
  /** Initiatives (34 §10): the list and one initiative. */
  Initiatives: 'initiatives',
  Initiative: 'initiative',
  /** Composition templates of initiatives (34 §15.6, pro): the list, a new one, one in its editor. */
  InitiativeTemplates: 'initiative_templates',
  InitiativeTemplateNew: 'initiative_template_new',
  InitiativeTemplate: 'initiative_template',
} as const;
export type AssistantPage = (typeof AssistantPage)[keyof typeof AssistantPage];
export const assistantPageSchema = z.enum(AssistantPage);

/** Ids a page is about; on the task page `nodeId` is the selected step. */
export type AssistantPageParam =
  | 'taskId'
  | 'nodeId'
  | 'projectId'
  | 'workflowKey'
  | 'knowledgeConversationId'
  | 'deckId'
  | 'designId'
  | 'slideId'
  | 'batchId'
  | 'scheduleId'
  | 'initiativeId'
  | 'templateKey'
  | 'gitReviewId'
  /** A team member's main email (33 §5.1). */
  | 'teamMember';

/** Params each page needs to be opened. */
export const ASSISTANT_PAGE_PARAMS = {
  [AssistantPage.Home]: [],
  [AssistantPage.Desktop]: [],
  [AssistantPage.Tasks]: [],
  [AssistantPage.Task]: ['taskId'],
  [AssistantPage.TaskPreview]: ['taskId'],
  [AssistantPage.Node]: ['taskId', 'nodeId'],
  [AssistantPage.Inbox]: [],
  [AssistantPage.Projects]: [],
  [AssistantPage.Project]: ['projectId'],
  [AssistantPage.Skills]: [],
  [AssistantPage.Memory]: [],
  [AssistantPage.Settings]: [],
  [AssistantPage.Git]: [],
  [AssistantPage.GitProject]: ['projectId'],
  [AssistantPage.GitReview]: ['gitReviewId'],
  [AssistantPage.Workflows]: [],
  [AssistantPage.Workflow]: ['workflowKey'],
  [AssistantPage.Roles]: [],
  [AssistantPage.Databases]: [],
  [AssistantPage.Tools]: [],
  [AssistantPage.Runtime]: [],
  [AssistantPage.Knowledge]: [],
  [AssistantPage.KnowledgeConversation]: ['knowledgeConversationId'],
  [AssistantPage.KnowledgeHistory]: [],
  [AssistantPage.Insights]: [],
  [AssistantPage.Team]: ['projectId'],
  [AssistantPage.TeamMember]: ['projectId', 'teamMember'],
  [AssistantPage.Ppt]: [],
  [AssistantPage.PptNew]: [],
  [AssistantPage.PptDeck]: ['deckId'],
  [AssistantPage.Designs]: [],
  [AssistantPage.DesignNew]: [],
  [AssistantPage.DesignWorkbench]: ['designId'],
  [AssistantPage.Batches]: [],
  [AssistantPage.BatchNew]: [],
  [AssistantPage.Batch]: ['batchId'],
  [AssistantPage.Schedules]: [],
  [AssistantPage.ScheduleNew]: [],
  [AssistantPage.Schedule]: ['scheduleId'],
  [AssistantPage.ScheduleEdit]: ['scheduleId'],
  [AssistantPage.Environment]: [],
  [AssistantPage.Initiatives]: [],
  [AssistantPage.Initiative]: ['initiativeId'],
  [AssistantPage.InitiativeTemplates]: [],
  [AssistantPage.InitiativeTemplateNew]: [],
  [AssistantPage.InitiativeTemplate]: ['templateKey'],
} as const satisfies Record<AssistantPage, readonly AssistantPageParam[]>;

/**
 * Forms `open_form` can open prefilled (15 §5), named by the operation they submit: credential fields of these
 * operations are typed by the user in the form, never by the assistant.
 */
export const AssistantForm = {
  StartTask: 'tasks.create',
  CreateSkill: 'skills.create',
  WorkflowFromPlan: 'workflows.fromPlan',
  TemplateFromInitiative: 'initiativeTemplates.fromInitiative',
  AddProject: 'projects.create',
  ProjectHosting: 'projects.setHosting',
  AddDbConnection: 'databases.create',
  EditDbConnection: 'databases.update',
} as const;
export type AssistantForm = (typeof AssistantForm)[keyof typeof AssistantForm];
export const assistantFormSchema = z.enum(AssistantForm);

/** What a chart in an assistant conversation draws (35, D138); `flow` comes from `show_flowchart`. */
export const ChartType = {
  Bar: 'bar',
  Line: 'line',
  Pie: 'pie',
  Flow: 'flow',
} as const;
export type ChartType = (typeof ChartType)[keyof typeof ChartType];

/** A flowchart node's shape (35 §3.2). */
export const FlowNodeShape = {
  Step: 'step',
  Decision: 'decision',
  Terminal: 'terminal',
} as const;
export type FlowNodeShape = (typeof FlowNodeShape)[keyof typeof FlowNodeShape];
export const flowNodeShapeSchema = z.enum(FlowNodeShape);

export const ConditionWaitStatus = {
  Pending: 'pending',
  Paused: 'paused',
  Woken: 'woken',
  Cancelled: 'cancelled',
  Expired: 'expired',
} as const;
export type ConditionWaitStatus = (typeof ConditionWaitStatus)[keyof typeof ConditionWaitStatus];
