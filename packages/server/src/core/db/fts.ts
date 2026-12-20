/**
 * SQLite FTS5 `trigram` helpers.
 *
 * The `trigram` tokenizer indexes 3-character sequences (including CJK characters), so any query token shorter than
 * 3 Unicode code points cannot match via `MATCH` and falls back to exact case-insensitive substring matching (`instr`).
 */

const MIN_TRIGRAM_CHARS = 3;

function quoteFtsToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

/**
 * Returns a safe FTS5 `MATCH` expression (AND across whitespace-separated tokens) when every token has at least
 * 3 Unicode characters, or `null` when callers must fall back to substring matching.
 */
export function buildFtsTrigramQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  if (tokens.some((token) => Array.from(token).length < MIN_TRIGRAM_CHARS)) return null;
  return tokens.map(quoteFtsToken).join(' ');
}

/**
 * Returns an OR-joined FTS5 `MATCH` expression from trigram-eligible terms extracted out of free-form user text
 * (used for memory recall ranking), capped to keep FTS query parsing bounded.
 */
export function buildFtsOrTrigramQuery(terms: readonly string[], maxTerms = 12): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    const trimmed = raw.trim();
    if (Array.from(trimmed).length < MIN_TRIGRAM_CHARS) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(quoteFtsToken(trimmed));
    if (unique.length >= maxTerms) break;
  }
  return unique.length === 0 ? null : unique.join(' OR ');
}

/** Extracts a compact snippet centered around the first match of `query` in `content`. */
export function extractSnippet(content: string, query: string, before = 30, after = 80): string {
  const compact = content.replace(/\s+/gu, ' ').trim();
  const needle = query.trim().toLowerCase();
  if (!needle) return compact.slice(0, before + after);
  const pos = compact.toLowerCase().indexOf(needle);
  if (pos < 0) return compact.slice(0, before + needle.length + after);
  const start = Math.max(0, pos - before);
  const end = Math.min(compact.length, pos + needle.length + after);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return `${prefix}${compact.slice(start, end)}${suffix}`;
}
