import { type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import type { MergedPermission } from './permission-history.tsx';

type ToolCallEntry = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolCall }>;
type ToolResultEntry = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>;

export const EXPLORATION_MIN_TOOLS = 2;

const NATIVE_READ_TOOLS = new Set(['read', 'list', 'todoread']);
const NATIVE_SEARCH_TOOLS = new Set(['grep', 'glob', 'codesearch', 'websearch', 'webfetch']);
const READONLY_SHELL_COMMANDS = new Set([
  'grep',
  'rg',
  'egrep',
  'fgrep',
  'find',
  'cat',
  'head',
  'tail',
  'sed',
  'ls',
  'wc',
  'tree',
]);
const SEARCH_SHELL_COMMANDS = new Set(['grep', 'rg', 'egrep', 'fgrep', 'find']);

export type ExplorationCategory = 'read' | 'search' | 'command';

export type ExplorationGroupData = {
  key: string;
  entries: TranscriptEntry[];
  readCount: number;
  searchCount: number;
  commandCount: number;
  thoughtCount: number;
  thoughtSeconds: number;
  autoAllowedCount: number;
  failedCount: number;
};

/** Classifies a tool call as read-only exploration suitable for collapsing into a summary group. */
export function classifyExplorationTool(call: ToolCallEntry): ExplorationCategory | null {
  const { tool, input } = call.data;
  if (NATIVE_READ_TOOLS.has(tool)) return 'read';
  if (NATIVE_SEARCH_TOOLS.has(tool)) return 'search';
  if (tool !== 'bash') return null;
  const raw = input.command;
  if (typeof raw !== 'string') return null;
  const command = raw.trim();
  if (command === '' || /[>;&`]|\$\(/.test(command)) return null;
  const firstToken = command.split(/\s+/)[0];
  if (firstToken === undefined || !READONLY_SHELL_COMMANDS.has(firstToken)) return null;
  return SEARCH_SHELL_COMMANDS.has(firstToken) ? 'search' : 'command';
}

export type StreamSegment =
  | { kind: 'entry'; entry: TranscriptEntry }
  | { kind: 'exploration'; group: ExplorationGroupData };

/**
 * Collapses contiguous completed runs of read-only tool calls (and intermediate reasoning) into summary groups.
 * Runs that are still active at the end of a busy conversation stay expanded.
 */
export function segmentExploration(
  entries: readonly TranscriptEntry[],
  {
    busy,
    results,
    seconds,
    mergedByToolSeq,
    foldedPermissions,
    foldedHistory,
  }: {
    busy: boolean;
    results: ReadonlyMap<string, ToolResultEntry>;
    seconds: ReadonlyMap<string, number>;
    mergedByToolSeq: ReadonlyMap<number, readonly MergedPermission[]>;
    foldedPermissions: ReadonlySet<number>;
    foldedHistory: ReadonlySet<number>;
  },
): StreamSegment[] {
  const segments: StreamSegment[] = [];
  let buffer: TranscriptEntry[] = [];
  let toolCount = 0;

  const isPassThrough = (entry: TranscriptEntry) =>
    entry.kind === TranscriptEntryKind.ToolResult ||
    entry.kind === TranscriptEntryKind.PermissionReply ||
    (entry.kind === TranscriptEntryKind.Permission && foldedPermissions.has(entry.seq)) ||
    foldedHistory.has(entry.seq);

  const flush = (isAtEnd: boolean) => {
    if (buffer.length === 0) return;
    // Keep trailing reasoning outside the group so conclusions or active thought stay visible.
    const trailing: TranscriptEntry[] = [];
    while (buffer.at(-1)?.kind === TranscriptEntryKind.Reasoning) {
      const tail = buffer.pop();
      if (tail !== undefined) trailing.unshift(tail);
    }
    if (toolCount >= EXPLORATION_MIN_TOOLS && !(busy && isAtEnd)) {
      let readCount = 0;
      let searchCount = 0;
      let commandCount = 0;
      let thoughtCount = 0;
      let thoughtSeconds = 0;
      let autoAllowedCount = 0;
      let failedCount = 0;
      for (const item of buffer) {
        if (item.kind === TranscriptEntryKind.Reasoning) {
          thoughtCount += 1;
          thoughtSeconds += seconds.get(item.partId) ?? 0;
        } else if (item.kind === TranscriptEntryKind.ToolCall) {
          const category = classifyExplorationTool(item);
          if (category === 'read') readCount += 1;
          else if (category === 'search') searchCount += 1;
          else if (category === 'command') commandCount += 1;
          autoAllowedCount += mergedByToolSeq.get(item.seq)?.length ?? 0;
          if (results.get(item.data.callId)?.data.status === 'error') failedCount += 1;
        }
      }
      const first = buffer[0];
      if (first !== undefined) {
        segments.push({
          kind: 'exploration',
          group: {
            key: `explore:${first.seq}`,
            entries: buffer,
            readCount,
            searchCount,
            commandCount,
            thoughtCount,
            thoughtSeconds,
            autoAllowedCount,
            failedCount,
          },
        });
      }
    } else {
      for (const item of buffer) segments.push({ kind: 'entry', entry: item });
    }
    for (const item of trailing) segments.push({ kind: 'entry', entry: item });
    buffer = [];
    toolCount = 0;
  };

  for (const entry of entries) {
    if (foldedHistory.has(entry.seq)) {
      if (buffer.length > 0) buffer.push(entry);
      else segments.push({ kind: 'entry', entry });
      continue;
    }
    if (entry.kind === TranscriptEntryKind.ToolCall && classifyExplorationTool(entry) !== null) {
      buffer.push(entry);
      toolCount += 1;
      continue;
    }
    if (buffer.length > 0 && (entry.kind === TranscriptEntryKind.Reasoning || isPassThrough(entry))) {
      buffer.push(entry);
      continue;
    }
    flush(false);
    segments.push({ kind: 'entry', entry });
  }
  flush(true);
  return segments;
}
