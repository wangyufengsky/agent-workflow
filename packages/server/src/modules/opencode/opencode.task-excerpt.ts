import { createHash } from 'node:crypto';
import { type SummaryManifest, summaryManifestSchema } from '@aw/shared';
import { closed, type Messages, revision, sensitiveContext, statements, verifiedExcerpt } from '@aw/shared/context';
import type { OpencodeClient } from './opencode.client.ts';
import { sourcePolicy } from './opencode.source-policy.ts';

type At = { directory: string; sessionId: string; messageId: string };
export type Excerpt = {
  epoch: string;
  revision: string;
  partId: string;
  validate: () => Promise<boolean>;
};
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function material(row: Messages[number], partId?: string) {
  if (row.info.role !== 'assistant' || !closed(row) || row.info.error) return;
  for (const part of row.parts) {
    if (partId && part.id !== partId) continue;
    if (
      part.type !== 'tool' ||
      !['grep', 'glob', 'read'].includes(part.tool) ||
      part.state.status !== 'completed' ||
      part.state.attachments?.length
    )
      continue;
    const output = part.state.output;
    if (
      output.length >= 12000 &&
      !sensitiveContext.test(output) &&
      !sensitiveContext.test(JSON.stringify(part.state.input))
    )
      return { output, partId: part.id };
  }
}

/** 可选的后台摘句只读取一个已完成的只读结果。它永远不提交或移动水位。 */
export async function taskEvidence(client: OpencodeClient, at: At, signal: AbortSignal, part?: string) {
  const row = await client.sessionMessage({ ...at, signal });
  if (!row || row.info.id !== at.messageId || row.info.sessionID !== at.sessionId || signal.aborted) return;
  const source = material(row, part);
  if (source) {
    const p = row.parts.find((p) => p.id === source.partId);
    if (
      p?.type !== 'tool' ||
      !(await sourcePolicy(client, at, 'agent' in row.info ? row.info.agent : row.info.mode, signal))(
        p.tool,
        p.state.input,
      )
    )
      return;
  }
  return source && { ...source, revision: revision(row, sha) };
}

export function excerptManifest(
  excerpt: Excerpt,
  source: string,
  messageId: string,
  quote: string,
): SummaryManifest | undefined {
  if (quote.length > 600 || !statements(source).includes(quote) || !verifiedExcerpt(source, quote, 'fact', false))
    return;
  return {
    version: 1,
    root: null,
    covered: [messageId],
    digest: excerpt.revision,
    references: [{ kind: 'fact', messageId, partId: excerpt.partId, quote, offset: source.indexOf(quote) }],
  };
}

export async function verifyTaskEvidence(
  client: OpencodeClient,
  at: At,
  signal: AbortSignal,
  manifest: unknown,
  text: string,
) {
  const checked = summaryManifestSchema.safeParse(manifest);
  if (!checked.success) return false;
  const { references, covered, digest } = checked.data;
  const [ref] = references;
  if (
    !ref ||
    references.length !== 1 ||
    covered.length !== 1 ||
    covered[0] !== at.messageId ||
    ref.messageId !== at.messageId ||
    text !== ref.quote
  )
    return false;
  const source = await taskEvidence(client, at, signal, ref.partId);
  return (
    !!source &&
    source.revision === digest &&
    source.output.indexOf(text) === ref.offset &&
    statements(source.output).includes(text) &&
    verifiedExcerpt(source.output, text, 'fact', false)
  );
}
