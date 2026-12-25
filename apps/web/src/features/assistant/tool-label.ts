import {
  AssistantToolName,
  assistantToolName,
  EntityKind,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  OPERATION_CONTRACTS,
  type OperationContract,
} from '@aw/shared';
import { ENTITY_COPY, TOOL_COPY } from '../../copy/assistant.ts';
import { operationTitle } from '../../copy/operations.ts';
import { relativeTo } from '../stream/stream-items.ts';

const OPERATION_BY_TOOL = new Map<string, OperationContract>(
  OPERATION_CONTRACTS.map((c) => [`${MCP_ASSISTANT_TOOL_PREFIX}${assistantToolName(c.id)}`, c] as const),
);
const APP_TOOLS: ReadonlySet<string> = new Set(Object.values(AssistantToolName));
const isAppTool = (name: string): name is AssistantToolName => APP_TOOLS.has(name);

/** Input fields of opencode's own tools that say what the call is about, in order of preference. */
const SUBJECT_FIELDS = ['filePath', 'path', 'command', 'pattern', 'url', 'query'] as const;
const PATH_FIELDS: ReadonlySet<string> = new Set(['filePath', 'path']);

export type ToolInfo = {
  /** 默认展示操作含义，展开该条详情可核对工具名。 */
  title: string;
  /** Set for the app's operations: their inputs read with the confirmation card's labels. */
  operation?: OperationContract;
  /** The file, command or address a native tool works on. */
  subject?: string;
};

/**
 * Turns a file path into a short label: paths inside `directory` become relative with middle ellipsis when deep;
 * paths outside `directory` keep only their filename so assistant file links stay readable.
 */
export function shortenPath(fullPath: string, directory?: string): string {
  if (directory !== undefined && directory !== '') {
    const rel = relativeTo(directory)(fullPath);
    if (rel !== fullPath.replaceAll('\\', '/')) {
      const parts = rel.split('/');
      if (parts.length <= 4) return rel;
      return `${parts[0]}/${parts[1]}/…/${parts.slice(-2).join('/')}`;
    }
  }
  return fullPath.split(/[\\/]/).at(-1) ?? fullPath;
}

function clipMid(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function shortTargetPath(raw: string): string {
  const clean = raw.replace(/^['"]|['"]$/g, '');
  const parts = clean.split('/').filter((part) => part !== '');
  if (parts.length <= 4) return clean;
  const suffix = clean.endsWith('/') ? '/' : '';
  return `${parts[0]}/${parts[1]}/…/${parts.slice(-2).join('/')}${suffix}`;
}

/** Keeps the first line of a shell command, compacting verbose grep/rg/mvn/pnpm invocations. */
export function summarizeCommand(command: string): string {
  const firstLine = command.trim().split('\n')[0] ?? command;
  if (firstLine.length <= 64) return firstLine;
  const tokens = firstLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const head = tokens[0];
  if (head === undefined) return firstLine;
  if (head === 'grep' || head === 'rg' || head === 'egrep' || head === 'fgrep') {
    const rest = tokens.slice(1).filter((t) => !t.startsWith('-') && t !== '--');
    const pattern = rest[0];
    const target = rest.at(1);
    if (pattern !== undefined) {
      const normalized = clipMid(pattern.replaceAll('\\|', '|'), 28);
      return target !== undefined ? `${head} ${normalized} · ${shortTargetPath(target)}` : `${head} ${normalized}`;
    }
  }
  if (head === 'mvn' || head === './mvnw') {
    const goals = tokens.slice(1).filter((t) => !t.startsWith('-'));
    const testArg = tokens.find((t) => t.startsWith('-Dtest='))?.slice(7);
    const goalText = goals.join(' ') || 'build';
    return testArg !== undefined ? `mvn ${goalText} · ${testArg}` : `mvn ${goalText}`;
  }
  if (head === 'pnpm' || head === 'npm') {
    const cleaned = tokens
      .slice(1)
      .filter((t, i, arr) => t !== '--filter' && arr[i - 1] !== '--filter' && t !== 'exec');
    if (cleaned.length > 0) {
      return `${head} ${cleaned.map((t) => (t.includes('/') ? shortTargetPath(t) : t)).join(' ')}`;
    }
  }
  return firstLine;
}

function subjectOf(input: Record<string, unknown>, directory?: string): string | undefined {
  for (const field of SUBJECT_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || value === '') continue;
    if (PATH_FIELDS.has(field)) return shortenPath(value, directory);
    if (field === 'command') return summarizeCommand(value);
    return value;
  }
  return undefined;
}

/** How a tool call of the assistant reads in the panel: an operation's title, the app tool's verb, or opencode's. */
export function describeTool(tool: string, input: Record<string, unknown>, directory?: string): ToolInfo {
  if (tool === MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL) return { title: TOOL_COPY.application };
  if (tool === MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS) {
    const title = input.action === 'describe' ? TOOL_COPY.describe : TOOL_COPY.search;
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) return { title };
    if (query === 'git-review') return { title, subject: ENTITY_COPY.kind[EntityKind.GitReview] };
    const target = OPERATION_BY_TOOL.get(MCP_ASSISTANT_TOOL_PREFIX + query);
    return { title, subject: target ? operationTitle(target.title) : query };
  }
  const operation = OPERATION_BY_TOOL.get(tool);
  if (operation !== undefined) {
    const title = operationTitle(operation.title);
    // 专用 MCP 工具的输入可以不同于同名的界面操作。
    return operation.expose.assistant ? { title, operation } : { title };
  }
  const appName = tool.startsWith(MCP_ASSISTANT_TOOL_PREFIX) ? tool.slice(MCP_ASSISTANT_TOOL_PREFIX.length) : tool;
  if (isAppTool(appName)) {
    const title = TOOL_COPY.app[appName];
    const connection = appName === AssistantToolName.InvestigateDatabase ? input.connection : undefined;
    return typeof connection === 'string' ? { title, subject: connection } : { title };
  }
  const native = TOOL_COPY.native[tool];
  const subject = subjectOf(input, directory);
  return {
    title: native ?? TOOL_COPY.external,
    ...(subject === undefined ? {} : { subject }),
  };
}
