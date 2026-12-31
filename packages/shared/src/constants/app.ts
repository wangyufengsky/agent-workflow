import { ViewportPreset } from '../enums/browser.ts';
import { DbType, dbTypeSchema } from '../enums/system.ts';
import { AcceptanceCheckKind } from '../enums/task.ts';
import { SessionAgent } from '../enums/workflow.ts';

export const APP_ID = 'agent-workflow';
export const APP_SOURCE_URL = 'https://github.com/wangyufengsky/agent-workflow';
/** How to add an MCP server to opencode, linked from the settings' list of the user's own (28 §4). */
export const OPENCODE_MCP_DOCS_URL = 'https://opencode.ai/docs/mcp-servers/';
export const APP_LICENSE = 'Apache-2.0';
/** The opencode version this app is built and tested against (SDK, recorded events); onboarding installs it. */
export const OPENCODE_VERSION = '1.19.0';
/**
 * opencode versions this app hosts (D156): `min` and later, through every patch release of the `max` minor
 * version; any other version is `version_mismatch`.
 */
export const OPENCODE_SUPPORTED_VERSIONS = { min: [1, 18, 0], max: [1, 90] } as const;
/** `OPENCODE_SUPPORTED_VERSIONS` as onboarding and the runtime page show it. */
export const OPENCODE_SUPPORTED_RANGE = `${OPENCODE_SUPPORTED_VERSIONS.min.join('.')} – ${OPENCODE_SUPPORTED_VERSIONS.max.join('.')}.x`;

/** Whether `opencode --version` output is a release inside `OPENCODE_SUPPORTED_VERSIONS`. */
export function isSupportedOpencodeVersion(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.split('.').map(Number);
  return (
    compareVersions(parts, OPENCODE_SUPPORTED_VERSIONS.min) >= 0 &&
    compareVersions(parts.slice(0, OPENCODE_SUPPORTED_VERSIONS.max.length), OPENCODE_SUPPORTED_VERSIONS.max) <= 0
  );
}

/**
 * The oldest git the app works with (D225): `rev-parse --end-of-options` came with 2.30. Debian 11 ships 2.30.2;
 * Ubuntu 20.04's 2.25 and older are not enough.
 */
export const GIT_MIN_VERSION = [2, 30, 0] as const;
export const GIT_MIN_VERSION_TEXT = GIT_MIN_VERSION.slice(0, 2).join('.');

/** Whether `git --version`'s number (`2.45.2`, `2.45.1.windows.1`, `2.39.5 (Apple Git-154)`) is `GIT_MIN_VERSION` or later. */
export function isSupportedGitVersion(version: string): boolean {
  const parts = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (parts === null) return false;
  return (
    compareVersions(
      parts.slice(1).map((p) => Number(p ?? 0)),
      GIT_MIN_VERSION,
    ) >= 0
  );
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
export const OPENCODE_AGENT_NAME = {
  [SessionAgent.Planner]: 'aw-planner',
  [SessionAgent.Executor]: 'aw-executor',
  [SessionAgent.DatabaseAnalyst]: 'aw-database-analyst',
  [SessionAgent.Reviewer]: 'aw-reviewer',
  [SessionAgent.Researcher]: 'aw-researcher',
  [SessionAgent.SlidesWriter]: 'aw-slides',
  [SessionAgent.Designer]: 'aw-designer',
  [SessionAgent.CodeReviewer]: 'aw-code-reviewer',
  [SessionAgent.Delegate]: 'aw-readonly-delegate',
} as const satisfies Record<SessionAgent, string>;
/** The app assistant's agent (15 §2); not a role base agent. */
export const OPENCODE_ASSISTANT_AGENT = 'aw-assistant';
export const OPENCODE_FUNCTIONAL_TEST_AGENT = 'aw-functional-tester';
export const APPROVER_ROLE_KEY = 'aw-approver';
export const CONTEXT_MANAGER_ROLE_KEY = 'context_manager';
export const KNOWLEDGE_MANAGER_ROLE_KEY = 'knowledge_manager';
/** 临时审批、交接和知识问答角色仅配置模型，不可分配工作流步骤或绑定执行技能。 */
export const isWorkflowRole = ({ key }: { key: string }) =>
  key !== APPROVER_ROLE_KEY && key !== CONTEXT_MANAGER_ROLE_KEY && key !== KNOWLEDGE_MANAGER_ROLE_KEY;
export const IMAGE_PROCESSOR_ROLE_KEY = 'image_processor';
export const OPENCODE_APPROVER_AGENT = 'aw-approver';
export const OPENCODE_DOCUMENT_AGENT = 'aw-document-processor';
export const OPENCODE_DATABASE_INVESTIGATOR_AGENT = 'aw-database-investigator';
export const OPENCODE_IMAGE_AGENT = 'aw-image-reader';
export const OPENCODE_COMPANION_AGENT = 'aw-companion';
export const COMPANION_WHISPER_TIMEOUT_MS = 60_000;
export const COMPANION_WHISPER_MAX_CHARS = 120;
/** OpenCode 用同样的规则生成 MCP 工具名，权限通配符必须匹配规范化后的名称。 */
export const opencodeToolName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
export const MCP_SERVER_NAME = 'agent-workflow';
export const MCP_ASSISTANT_SERVER_NAME = 'agent-workflow-app';
export const TASK_KEY_PREFIX = 'T-';
/** A batch is shown as `B-<seq>` (20 §6). */
export const BATCH_KEY_PREFIX = 'B-';
/** The one placeholder of a batch's requirement template, replaced by each target (20 §2). */
export const BATCH_TARGET_PLACEHOLDER = '{{target}}';
/** An initiative is shown as `I-<seq>` (34 §9). */
export const INITIATIVE_KEY_PREFIX = 'I-';
/** The one placeholder of a composition template's requirements, replaced by the user's requirement (34 §15.2). */
export const INITIATIVE_TEMPLATE_PLACEHOLDER = '{{requirement}}';
/** Name of the attachment each work package's task gets about the initiative (34 §7). */
export const INITIATIVE_BACKGROUND_NAME = '需求计划背景.md';
export const BRANCH_PREFIX = 'aw/';
export const BRANCH_SLUG_MAX = 40;
/** Project slug: the project's directory name under the worktree root. */
export const PROJECT_SLUG_MAX = 40;
export const API_PREFIX = '/api/v1';
export const MCP_EXEC_PATH = '/mcp/exec';
export const MCP_ASSISTANT_PATH = '/mcp/assistant';
/** Attachment originals under the data directory (30 §3.1): `attachments/<id>/original`. */
export const ATTACHMENTS_DIR = 'attachments';
/** Request header carrying an upload's URL-encoded display name (11 §14.1). */
export const ATTACHMENT_NAME_HEADER = 'x-attachment-name';
/** Imported PPT template assets under the data directory: `deck-templates/<id>/<role>.<ext>`. */
export const DECK_TEMPLATES_DIR = 'deck-templates';
/** Request header carrying an imported PPT template file's URL-encoded name. */
export const DECK_TEMPLATE_NAME_HEADER = 'x-deck-template-name';
/**
 * Assistant working directory under the data directory (03 §7): its sessions run there; generated files go to
 * `files/<conversationId>/`, message streams to `conversations/<conversationId>.jsonl`.
 */
export const ASSISTANT_DIR = 'assistant';
export const ASSISTANT_FILES_DIR = 'files';
export const ASSISTANT_CONVERSATIONS_DIR = 'conversations';
/**
 * Cited files under these directories, or with these extensions, are documentation; every other file is code
 * (18 §6.1). Matched case-insensitively.
 */
export const KNOWLEDGE_DOC_DIRS = ['docs', 'doc'] as const;
export const KNOWLEDGE_DOC_EXTENSIONS = ['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc'] as const;
/** Fixed backend port in development so the Vite dev server can proxy to it; production uses a random port. */
export const DEV_API_PORT = 47821;
export const DEV_WEB_PORT = 47822;
/** Override the development ports, so several checkouts can run side by side (D78). */
export const DEV_PORT_ENV = { api: 'AW_DEV_API_PORT', web: 'AW_DEV_WEB_PORT' } as const;

/**
 * The development ports, the one place they are read: the Vite configs, Electron main and Playwright all call it.
 * `defaults` replaces the fixed ports for a caller that lets the system choose (browser E2E passes `api: 0`).
 */
export function devPorts(
  env: Readonly<Record<string, string | undefined>>,
  defaults: { api?: number; web?: number } = {},
): { api: number; web: number } {
  return {
    api: parsePort(env, DEV_PORT_ENV.api, defaults.api ?? DEV_API_PORT),
    web: parsePort(env, DEV_PORT_ENV.web, defaults.web ?? DEV_WEB_PORT),
  };
}

function parsePort(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number (1-65535), got "${value}"`);
  }
  return port;
}
/** Written in acceptance commands for the project's check command; replaced when nodes are created (13 §1). */
export const PROJECT_CHECK_PLACEHOLDER = '$PROJECT_CHECK';
/**
 * scrypt cost for a new master password (D167): 128 MiB and about half a second per guess, so a copied app.db is slow
 * to brute-force. Each vault keeps the parameters it was made with.
 */
export const MASTER_PASSWORD_SCRYPT = { N: 2 ** 17, r: 8, p: 1 } as const;
/** Author and committer of the commits the backend makes for tasks (09 §3) unless `git.commitIdentity` is set (D227). */
export const GIT_COMMIT_IDENTITY = { name: 'agent-workflow', email: 'agent-workflow@localhost' } as const;
/** Branch and message of the first commit when the app puts a directory under Git (D153). */
export const GIT_INIT_BRANCH = 'main';
export const GIT_INIT_COMMIT_MESSAGE = 'Initial commit';
/** The connection form's port for each database type (24 §2). */
export const DB_DEFAULT_PORT = {
  [DbType.Mysql]: 3306,
  [DbType.Postgresql]: 5432,
  [DbType.Opengauss]: 5432,
  [DbType.Sqlserver]: 1433,
  [DbType.Goldendb]: 3306,
  [DbType.Clickhouse]: 8123,
  [DbType.Oracle]: 1521,
} as const satisfies Record<DbType, number>;
/** The statements `db_query` runs, by the connection's database (24 §4): its SQL dialect decides. */
export const DB_READ_ONLY_STATEMENTS = {
  [DbType.Mysql]: ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  [DbType.Goldendb]: ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  [DbType.Postgresql]: ['SELECT', 'SHOW', 'EXPLAIN'],
  [DbType.Opengauss]: ['SELECT', 'SHOW', 'EXPLAIN'],
  [DbType.Sqlserver]: ['SELECT'],
  [DbType.Clickhouse]: ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  [DbType.Oracle]: ['SELECT'],
} as const satisfies Record<DbType, readonly string[]>;

/** `DB_READ_ONLY_STATEMENTS` with the types that allow the same statements together, for descriptions. */
export function readOnlyStatementGroups(): Array<{ types: DbType[]; statements: readonly string[] }> {
  const groups: Array<{ types: DbType[]; statements: readonly string[] }> = [];
  for (const type of dbTypeSchema.options) {
    const statements = DB_READ_ONLY_STATEMENTS[type];
    const same = groups.find((g) => g.statements.join() === statements.join());
    if (same === undefined) groups.push({ types: [type], statements });
    else same.types.push(type);
  }
  return groups;
}

/** CSS pixels of each viewport preset (29 §6 `browser_viewport`); always set through device metrics, DPR 1. */
export const VIEWPORT_SIZES = {
  [ViewportPreset.Desktop]: { width: 1280, height: 800, mobile: false },
  [ViewportPreset.Tablet]: { width: 768, height: 1024, mobile: true },
  [ViewportPreset.Mobile]: { width: 390, height: 844, mobile: true },
} as const satisfies Record<ViewportPreset, { width: number; height: number; mobile: boolean }>;
/** Viewports a page check uses when its step names none (29 §7.1). */
export const PAGE_CHECK_VIEWPORTS = [ViewportPreset.Desktop, ViewportPreset.Mobile] as const;
/** Checks of a step run in this order (29 §7.2): no page check once a command failed, no review on a broken page. */
export const CHECK_KIND_ORDER = [
  AcceptanceCheckKind.DiffScope,
  AcceptanceCheckKind.Command,
  AcceptanceCheckKind.Browser,
  AcceptanceCheckKind.AiReview,
] as const;

/** 证书签发机构不受信任。网页加载事件返回名称，CDP 和 Electron 证书事件返回带前缀的原因。 */
export const BROWSER_UNTRUSTED_ISSUER = 'ERR_CERT_AUTHORITY_INVALID';
export const BROWSER_UNTRUSTED_ISSUER_REASON = `net::${BROWSER_UNTRUSTED_ISSUER}`;

/** Keys `browser_press` accepts (29 §6), by their DOM `KeyboardEvent.key` names. */
export const BROWSER_KEYS = [
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];
