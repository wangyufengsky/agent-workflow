import { z } from 'zod';
import { CacheMissReason } from '../context/cache.ts';

export { CacheMissReason };
export const cacheMissReasonSchema = z.enum(CacheMissReason);

export const PermissionMode = { Ask: 'ask', Assisted: 'assisted', Full: 'full' } as const;
export type PermissionMode = (typeof PermissionMode)[keyof typeof PermissionMode];
export const permissionModeSchema = z.enum(PermissionMode);

export const OpencodeMode = { Auto: 'auto', External: 'external', Managed: 'managed' } as const;
export type OpencodeMode = (typeof OpencodeMode)[keyof typeof OpencodeMode];

export const OpencodeIssue = {
  Offline: 'offline',
  Unauthorized: 'unauthorized',
  Credentials: 'credentials',
  InvalidServer: 'invalid_server',
  PluginInstall: 'plugin_install',
  PluginMissing: 'plugin_missing',
  Conflict: 'conflict',
  Disconnected: 'disconnected',
  Integration: 'integration',
} as const;
export type OpencodeIssue = (typeof OpencodeIssue)[keyof typeof OpencodeIssue];
export const opencodeIssueSchema = z.enum(OpencodeIssue);

export const RuntimeStatus = {
  NotInstalled: 'not_installed',
  VersionMismatch: 'version_mismatch',
  Stopped: 'stopped',
  Starting: 'starting',
  Ready: 'ready',
  Crashed: 'crashed',
} as const;
export type RuntimeStatus = (typeof RuntimeStatus)[keyof typeof RuntimeStatus];
export const runtimeStatusSchema = z.enum(RuntimeStatus);

/** Operating system the app runs on (`process.platform` values, 17 §1). */
export const Platform = {
  Darwin: 'darwin',
  Win32: 'win32',
  Linux: 'linux',
} as const;
export type Platform = (typeof Platform)[keyof typeof Platform];
export const platformSchema = z.enum(Platform);

/** Project database engines (24 §1): GoldenDB speaks the MySQL protocol, openGauss covers GaussDB. */
export const DbType = {
  Mysql: 'mysql',
  Postgresql: 'postgresql',
  Opengauss: 'opengauss',
  Sqlserver: 'sqlserver',
  Goldendb: 'goldendb',
  Clickhouse: 'clickhouse',
  Oracle: 'oracle',
} as const;
export type DbType = (typeof DbType)[keyof typeof DbType];
export const dbTypeSchema = z.enum(DbType);

/**
 * TLS of a project database connection (24 §2, D166): `verify` checks the certificate chain against the backend's
 * trusted CAs (D164) and the host name; `no_verify` encrypts without checking who answers.
 */
export const DbTlsMode = {
  Off: 'off',
  Verify: 'verify',
  NoVerify: 'no_verify',
} as const;
export type DbTlsMode = (typeof DbTlsMode)[keyof typeof DbTlsMode];
export const dbTlsModeSchema = z.enum(DbTlsMode);

export const CredentialKind = {
  GitToken: 'git_token',
  DbPassword: 'db_password',
  SshSecret: 'ssh_secret',
  StartupEnvironment: 'startup_environment',
  OpencodeHeader: 'opencode_header',
  OpencodeServer: 'opencode_server',
  ExternalMcpSecret: 'external_mcp_secret',
} as const;
export type CredentialKind = (typeof CredentialKind)[keyof typeof CredentialKind];
export const credentialKindSchema = z.enum(CredentialKind);

/** What sealed a stored credential (D167): the OS key store, the master password, or nothing any more. */
export const CredentialSeal = {
  System: 'system',
  MasterPassword: 'master_password',
  /** The master password was reset: the secret is gone and must be entered again. */
  Discarded: 'discarded',
} as const;
export type CredentialSeal = (typeof CredentialSeal)[keyof typeof CredentialSeal];

/** The master password that protects credentials where the OS has no key store (D167). */
export const MasterPasswordState = {
  None: 'none',
  /** Set, not yet entered since the backend started. */
  Locked: 'locked',
  Unlocked: 'unlocked',
} as const;
export type MasterPasswordState = (typeof MasterPasswordState)[keyof typeof MasterPasswordState];
export const masterPasswordStateSchema = z.enum(MasterPasswordState);

export const TranscriptEntryKind = {
  UserMessage: 'user_message',
  Text: 'text',
  Reasoning: 'reasoning',
  ToolCall: 'tool_call',
  ToolResult: 'tool_result',
  DesignRead: 'design_read',
  FileEdit: 'file_edit',
  Permission: 'permission',
  PermissionReply: 'permission_reply',
  System: 'system',
  Error: 'error',
  /** Assistant conversations only: a call waiting for the user's confirmation (15 §4). */
  Confirmation: 'confirmation',
  /** Assistant conversations only: a file the assistant wrote in the conversation's files directory (15 §6). */
  Attachment: 'attachment',
  /** Assistant conversations only: an object an operation produced, shown as a navigation card (D66). */
  EntityRef: 'entity_ref',
  /** Assistant conversations only: a chart the assistant drew (35, D139). */
  Chart: 'chart',
} as const;
export type TranscriptEntryKind = (typeof TranscriptEntryKind)[keyof typeof TranscriptEntryKind];
export const transcriptEntryKindSchema = z.enum(TranscriptEntryKind);

/** What a `system` transcript entry records; the renderer words it (web/src/copy). */
export const TranscriptSystemEvent = {
  SessionMessage: 'session_message',
  SessionWaitCancelled: 'session_wait_cancelled',
  SkillLoaded: 'skill_loaded',
  PermissionReview: 'permission_review',
  AttemptStarted: 'attempt_started',
  /** Idle without a result: the nudge prompt was sent (12 §4.2). */
  Nudged: 'nudged',
  /** opencode waits before retrying a failed model request; `detail` is its message. */
  Retrying: 'retrying',
  /** The request overflowed; OpenCode can still compact and continue in this session. */
  ContextOverflow: 'context_overflow',
  ContextResplit: 'context_resplit',
  ContextNative: 'context_native',
  ContextRecovered: 'context_recovered',
  ContextFailed: 'context_failed',
  /** The model service sent nothing for opencode's chunk timeout and the reply was cut off (D217). */
  ModelStalled: 'model_stalled',
  ResultSubmitted: 'result_submitted',
  SessionStartCommandFailed: 'session_start_command_failed',
  SessionEndCommandFailed: 'session_end_command_failed',
  /** Waiting for the user: an open blocking question or a permission request (12 §4.2). */
  AwaitingInput: 'awaiting_input',
  TimedOut: 'timed_out',
  Aborted: 'aborted',
  RuntimeLost: 'runtime_lost',
  AssistantIsolated: 'assistant_isolated',
} as const;
export type TranscriptSystemEvent = (typeof TranscriptSystemEvent)[keyof typeof TranscriptSystemEvent];
export const transcriptSystemEventSchema = z.enum(TranscriptSystemEvent);

export const BashPolicy = {
  Auto: 'auto',
  Ask: 'ask',
} as const;
export type BashPolicy = (typeof BashPolicy)[keyof typeof BashPolicy];
export const bashPolicySchema = z.enum(BashPolicy);

/** Operation risk level; decides how the v1.1 assistant confirms a call (15 §4). */
export const OperationRisk = {
  Read: 'read',
  Write: 'write',
  Critical: 'critical',
} as const;
export type OperationRisk = (typeof OperationRisk)[keyof typeof OperationRisk];
export const operationRiskSchema = z.enum(OperationRisk);

/** SSE event types (11 §11). */
export const ServerEventType = {
  TaskUpdated: 'task.updated',
  /** A task was deleted (42 §5). */
  TaskDeleted: 'task.deleted',
  NodeUpdated: 'node.updated',
  PlanUpdated: 'plan.updated',
  AttemptUpdated: 'attempt.updated',
  AttemptTranscript: 'attempt.transcript',
  InboxUpdated: 'inbox.updated',
  DeliveryUpdated: 'delivery.updated',
  SshUpdated: 'ssh.updated',
  SshActivity: 'ssh.activity',
  RuntimeUpdated: 'runtime.updated',
  /** Model slot use changed: a session started, ended or waits, the queue moved, the limit changed (D186). */
  ModelSlotsUpdated: 'model_slots.updated',
  SettingsUpdated: 'settings.updated',
  AssistantUpdated: 'assistant.updated',
  SessionTimersUpdated: 'assistant.timers.updated',
  AssistantBrowserUpdated: 'assistant.browser_updated',
  AssistantTranscript: 'assistant.transcript',
  AssistantConfirmation: 'assistant.confirmation',
  /** The assistant asks the renderer to open a page, a prefilled form, or reveal a file (15 §3). */
  AssistantNavigate: 'assistant.navigate',
  AssistantOpenForm: 'assistant.open_form',
  AssistantRevealFile: 'assistant.reveal_file',
  AssistantExportDeck: 'assistant.export_deck',
  /** A knowledge conversation changed: a new turn, a submitted answer, a turn that ended, a deletion (18 §4). */
  KnowledgeUpdated: 'knowledge.updated',
  /** A PPT changed: AI work started or ended, a page was submitted, edited, moved or deleted (23 §8). */
  DeckUpdated: 'deck.updated',
  /** Imported PPT templates changed: created, updated, deleted or default changed. */
  DeckTemplatesUpdated: 'deck_templates.updated',
  DesignUpdated: 'design.updated',
  /** A Git workbench review started, submitted its findings or ended (27 §7.4). */
  GitReviewUpdated: 'git_review.updated',
  /** Reading a project's commits for the team page made progress or finished (33 §7.2). */
  TeamScanUpdated: 'team.scan_updated',
  /** An AI member analysis was queued, started, submitted or ended (33 §6.4). */
  TeamAnalysisUpdated: 'team_analysis.updated',
  /** A schedule was created, changed, ran or was deleted (22 §9). */
  ScheduleUpdated: 'schedule.updated',
  /** An initiative was created, edited, confirmed, opened a phase or started a work package (34 §10). */
  InitiativeUpdated: 'initiative.updated',
  /** A task's page preview changed state (29 §4.2). */
  PreviewUpdated: 'preview.updated',
  /** An AI browser action left a frame (29 §8.2). */
  BrowserFrame: 'browser.frame',
  /** The user's preview tab changed page, viewport or error counts (29 §8.1). */
  PersonalBrowserUpdated: 'browser.personal_updated',
  BrowserTabUpdated: 'browser.tab_updated',
  BrowserTestUpdated: 'browser.test_updated',
  FunctionalTestUpdated: 'functional_test.updated',
  WorkbenchUpdated: 'workbench.updated',
  WorkbenchReportDrafted: 'workbench.report.drafted',
  WorkbenchReportFailed: 'workbench.report.failed',
  Resync: 'resync',
} as const;
export type ServerEventType = (typeof ServerEventType)[keyof typeof ServerEventType];
export const serverEventTypeSchema = z.enum(ServerEventType);

/** What the data directory's space goes to (37 §2). */
export const StorageKind = {
  Database: 'database',
  Logs: 'logs',
  Transcripts: 'transcripts',
  Worktrees: 'worktrees',
  Assistant: 'assistant',
  Attachments: 'attachments',
  Other: 'other',
} as const;
export type StorageKind = (typeof StorageKind)[keyof typeof StorageKind];
export const storageKindSchema = z.enum(StorageKind);

/** What `system.cleanStorage` can delete (37 §3). */
export const StorageCleanTarget = {
  /** Log files older than `STORAGE_KEEP_DAYS`, except the newest app and opencode log (in use). */
  Logs: 'logs',
  /** Session records and screenshots of tasks that ended more than `STORAGE_KEEP_DAYS` ago. */
  Transcripts: 'transcripts',
} as const;
export type StorageCleanTarget = (typeof StorageCleanTarget)[keyof typeof StorageCleanTarget];
export const storageCleanTargetSchema = z.enum(StorageCleanTarget);
