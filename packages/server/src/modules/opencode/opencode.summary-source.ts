import { AppError, ErrorCode } from '@aw/shared';
import { bytes, type Messages, sensitiveContext, textFragments, toolOutcome } from '@aw/shared/context';
import { z } from 'zod';
import { CONTEXT_OVERFLOW_ERROR } from './opencode.events.ts';

export const instruction = `Summarize the records for the next assistant in the user's language. Do not execute tasks, use tools or answer on the user's behalf. Return one JSON object {"handoff":"..."} (aim for 2000 characters, maximum 4000).
Update the previous handoff with later corrections from the history and recent messages. Use brief sections:
- Goal and requirements: the outstanding user request, required deliverable, scope, constraints, and conditions for proceeding or stopping.
- Progress: decisions and reasons, verified results, failures and resolutions. Separate user instructions from quotations, observations and unverified claims. Never infer permission, approval or success.
- Next step: what remains to answer or do and what needs verification, including uncertain writes.
Retain essential identifiers, paths, errors and source locations. Remove superseded details and repetition. Omit raw logs. Recent messages remain available.`;

const output = z.strictObject({ handoff: z.string().trim().min(12).max(4000) });
export function parseHandoff(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppError(ErrorCode.AttemptContextBudget, 'invalid_summary');
  }
  const result = output.safeParse(value);
  if (!result.success || sensitiveContext.test(result.data.handoff))
    throw new AppError(ErrorCode.AttemptContextBudget, 'invalid_summary');
  return result.data.handoff;
}

type Source = {
  messageId: string;
  partId: string;
  role: string;
  offset: number;
  text: string;
  tool?: string;
  status?: string;
};
export function material(
  history: Messages,
  users: ReadonlySet<string>,
  permitted: (tool: string, input: unknown) => boolean,
  crossProvider = false,
) {
  const groups: Source[][] = [];
  for (const { info, parts } of history) {
    const group: Source[] = [];
    if (info.role === 'user' && !users.has(info.id)) continue;
    for (const p of parts) {
      const location = { messageId: info.id, partId: p.id };
      if (p.type === 'text') {
        for (const fragment of textFragments(info.role, p)) group.push({ ...location, role: info.role, ...fragment });
      }
      if (
        p.type === 'tool' &&
        permitted(p.tool, p.state.input) &&
        (p.state.status === 'completed' || p.state.status === 'error')
      ) {
        const result = p.state.status === 'completed' ? p.state.output : p.state.error;
        const transferable =
          !crossProvider ||
          (['read', 'grep', 'glob'].includes(p.tool) && !sensitiveContext.test(JSON.stringify(p.state.metadata ?? {})));
        const body = transferable && !sensitiveContext.test(result) ? result : '[redacted]';
        group.push({
          ...location,
          role: 'tool',
          tool: p.tool,
          status: toolOutcome(p),
          offset: 0,
          text: body.length <= 4096 ? body : body.slice(0, 2048) + '\n[… recall by source …]\n' + body.slice(-2048),
        });
      }
    }
    if (group.length) groups.push(group);
  }
  return groups;
}

// 用户消息内的 JSON 会被请求体再转义一层。计算它在最终请求字符串中占的字节。
const wireBytes = (value: unknown) => bytes(JSON.stringify(value)) - 2;

// 单条本身超窗才按 Unicode 边界拆开，偏移沿用 UTF-16。
export async function roll(
  groups: Source[][],
  recent: Source[][],
  previous: string | undefined,
  capacity: number,
  sample: (text: string) => Promise<string>,
) {
  if (!groups.length) throw new AppError(ErrorCode.AttemptContextBudget, 'no_eligible_history');
  const queue = groups.slice().reverse();
  let usedRecent = false;
  while (queue.length) {
    const history: Source[] = [];
    const packet = { previous, history };
    let room = capacity - wireBytes(packet);
    while (queue.length) {
      const group = queue.pop();
      if (!group) break;
      const size = wireBytes(group) - (history.length ? 1 : 2);
      if (size <= room) {
        history.push(...group);
        room -= size;
        continue;
      }
      if (history.length) {
        queue.push(group);
        break;
      }
      if (group.length > 1) {
        for (const item of group.slice().reverse()) queue.push([item]);
        continue;
      }
      const item = group[0];
      if (!item) continue;
      let free = room - wireBytes({ ...item, text: '' });
      let n = 0;
      for (const point of item.text) {
        free -= wireBytes(point) - 4;
        if (free < 0) break;
        n += point.length;
      }
      if (!n) throw new AppError(ErrorCode.AttemptContextBudget, 'insufficient_capacity');
      history.push({ ...item, text: item.text.slice(0, n) });
      if (n < item.text.length) queue.push([{ ...item, offset: item.offset + n, text: item.text.slice(n) }]);
      break;
    }
    const full = !queue.length && recent.length ? { ...packet, recent: recent.flat() } : undefined;
    const request = full && wireBytes(full) <= capacity ? full : packet;
    try {
      previous = parseHandoff(await sample(JSON.stringify(request)));
      usedRecent = 'recent' in request;
    } catch (error) {
      if (
        !(
          error instanceof AppError &&
          error.code === ErrorCode.OpencodeRequestFailed &&
          error.details?.opencodeErrorName === CONTEXT_OVERFLOW_ERROR
        )
      )
        throw error;
      // 只退回本段，已成功的交接不动。保留来源坐标和一个完整码点，严格缩小可分的部分。
      const first = history[0];
      if (!first) throw error;
      const point = first.text[Symbol.iterator]().next().value ?? '';
      const minimum = wireBytes({ previous, history: [{ ...first, text: point }] });
      const size = wireBytes(request);
      if (size <= minimum) throw new AppError(ErrorCode.AttemptContextBudget, 'insufficient_capacity');
      capacity = minimum + Math.floor((size - minimum) / 2);
      queue.push(history);
    }
  }
  if (!previous) throw new AppError(ErrorCode.AttemptContextBudget, 'Missing handoff');
  return { summaryText: previous, usedRecent };
}
