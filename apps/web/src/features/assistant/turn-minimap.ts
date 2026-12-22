import { type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { locationKey } from './reading-position.ts';

export type ConversationTurn = {
  /** 1-based index in the currently loaded transcript. */
  index: number;
  /** UserMessage's `seq`. */
  seq: number;
  /** DOM `data-message-key` of the UserMessage container. */
  messageKey: string;
  /** Unix timestamp (ms) of the UserMessage. */
  ts: number;
  /** Clean single-paragraph preview of what the user asked. */
  prompt: string;
  /** Clean single-paragraph preview of the assistant's text reply in this turn, if any. */
  reply: string;
};

const MAX_PREVIEW_CHARS = 240;

/**
 * Strips common Markdown syntax into crisp plain text for compact hover preview cards.
 * Avoids showing raw `**`, `#`, code fences, or URLs inside small tooltips.
 */
export function toPreviewText(raw: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = raw
    // Replace fenced code blocks with their first meaningful line (or a short marker).
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, body: string) => {
      const firstLine = body
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      return firstLine ? ` ${firstLine} ` : ' [代码] ';
    })
    // Images: ![alt](url) -> alt
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Links: [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Heading markers & blockquote prefixes at line starts
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*)/gm, '')
    // Unordered / ordered list prefixes
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    // Inline code backticks
    .replace(/`([^`]+)`/g, '$1')
    // Emphasis / strikethrough markers
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(?<!\w)([*_])([^*_\n]+)\1(?!\w)/g, '$2')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Groups transcript entries into user-initiated turns for the side minimap.
 * Each `UserMessage` opens a new turn; subsequent `Text` entries before the next `UserMessage`
 * form that turn's reply summary.
 */
export function extractConversationTurns(entries: readonly TranscriptEntry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let currentReplyParts: string[] = [];

  const flushReply = () => {
    const last = turns.at(-1);
    if (last !== undefined && currentReplyParts.length > 0) {
      last.reply = toPreviewText(currentReplyParts.join(' '));
    }
    currentReplyParts = [];
  };

  for (const entry of entries) {
    if (entry.kind === TranscriptEntryKind.UserMessage) {
      flushReply();
      const promptText = toPreviewText(entry.data.text);
      const attachmentNames = entry.data.attachments?.map((item) => item.name) ?? [];
      const fallback =
        attachmentNames.length > 0 ? ASSISTANT_COPY.turnNav.attachmentsOnly(attachmentNames) : ASSISTANT_COPY.untitled;
      turns.push({
        index: turns.length + 1,
        seq: entry.seq,
        messageKey: locationKey(entry),
        ts: entry.ts,
        prompt: promptText || fallback,
        reply: '',
      });
    } else if (entry.kind === TranscriptEntryKind.Text && turns.length > 0) {
      const trimmed = entry.data.text.trim();
      if (trimmed.length > 0) currentReplyParts.push(trimmed);
    }
  }
  flushReply();

  return turns;
}

/**
 * Computes the horizontal tick width (in px) for a turn index with a smooth fisheye wave
 * around the currently hovered tick.
 */
export function tickWidthFor(index: number, activeIndex: number, hoveredIndex: number | null): number {
  const isActive = index === activeIndex;
  if (hoveredIndex === null) {
    return isActive ? 20 : 10;
  }
  const distance = Math.abs(index - hoveredIndex);
  let waveWidth: number;
  if (distance === 0) waveWidth = 24;
  else if (distance === 1) waveWidth = 17;
  else if (distance === 2) waveWidth = 13;
  else if (distance === 3) waveWidth = 10;
  else waveWidth = 8;

  return isActive ? Math.max(waveWidth, 16) : waveWidth;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Formats a turn timestamp concisely: `HH:mm` for today, `MM/DD HH:mm` for earlier days. */
export function formatTurnTime(ts: number, nowMs = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const date = new Date(ts);
  const now = new Date(nowMs);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return time;
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${time}`;
}
