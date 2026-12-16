import type { Prompts } from '@aw/builtin';
import { budgetSnapshotSchema, type ContextDetailDTO } from '@aw/shared';
import {
  activeWindow,
  authoredText,
  billedStep,
  closed,
  DEFAULT_BYTES_PER_TOKEN,
  hasModelContent,
  historySize,
  type Messages,
  referenceText,
  SUMMARY_LABEL,
  sensitiveContext,
} from '@aw/shared/context';
import { type OpencodeClient, parseModelRef } from './opencode.client.ts';
import { contextBasePrompt } from './opencode.config.ts';
import type { createBudgetSnapshots } from './opencode.context.ts';
import { type ContextOwner, recallToolName } from './opencode.context-owner.ts';
import type { AssistantManager } from './opencode.manager.ts';
import { sourcePolicy } from './opencode.source-policy.ts';
import type { WindowStore } from './opencode.window-store.ts';
import { digest } from './opencode.window-store.ts';

const safe = (text: string) => (sensitiveContext.test(text) ? '…' : text);
const PREVIEW_CHARS = 8192;
function preview(text: string) {
  return { preview: text.slice(0, PREVIEW_CHARS), length: text.length, truncated: text.length > PREVIEW_CHARS };
}
function body(m: Messages[number], managed = false) {
  return m.parts
    .flatMap((p) => {
      if (p.type === 'text')
        return p.ignored || p.synthetic || p.text.includes('<system-reminder>')
          ? []
          : [safe(authoredText(m.info.role, p).text)];
      if (p.type === 'tool' && (managed || !['read', 'grep', 'glob'].includes(p.tool))) return [safe(p.tool)];
      if (p.type === 'tool')
        return [
          safe(p.tool),
          safe(
            p.state.status === 'completed'
              ? p.state.output
              : p.state.status === 'error'
                ? p.state.error
                : p.state.status,
          ),
        ];
      if (p.type === 'file') return [p.mime];
      if (p.type === 'compaction') return ['compaction'];
      return [];
    })
    .join('\n');
}
export function createContextInspector(
  opencode: OpencodeClient,
  snapshots: ReturnType<typeof createBudgetSnapshots>,
  manager: AssistantManager,
  windows: WindowStore,
  prompts: Prompts,
  mcpToolBytes: (execution: boolean) => number,
  canProject: (directory: string) => boolean,
  recallTool: (
    owner: ContextOwner,
    sessionId: string,
    directory: string,
    agent?: string,
  ) => Promise<string | undefined>,
) {
  const nativeSizes = new Map<string, Promise<number>>();
  function nativeBytes(directory: string, model: string) {
    const key = JSON.stringify([directory, model]);
    const known = nativeSizes.get(key);
    if (known) return known;
    const size = opencode.nativeToolBytes(directory, parseModelRef(model)).catch(() => {
      if (nativeSizes.get(key) === size) nativeSizes.delete(key);
      return 0; // 原生定义暂不可用，仍计入 AW MCP，刷新可重新读取。
    });
    nativeSizes.set(key, size);
    const oldest = nativeSizes.keys().next().value;
    if (nativeSizes.size > 64 && oldest !== undefined) nativeSizes.delete(oldest);
    return size;
  }
  return async function inspect({
    sessionId,
    directory,
    stopped = false,
    model: configured = null,
    owner,
  }: {
    sessionId: string | null;
    directory: string;
    stopped?: boolean;
    model?: string | null;
    owner: ContextOwner;
  }): Promise<ContextDetailDTO> {
    const cached = sessionId ? snapshots.get(sessionId) : undefined;
    const saved = sessionId ? windows.latest(sessionId) : undefined;
    const current =
      saved && cached?.window?.requestId === saved.window.requestId
        ? { ...saved, receipt: cached.receipt }
        : (saved ?? cached);
    const snapshot = current?.ownerId === owner.id ? current : undefined;
    // 只有上游已响应的请求才能与账单、实际投影配对。预备中的新代永不覆盖前一回执。
    const budget = snapshot ? budgetSnapshotSchema.parse(snapshot) : null;
    const latest = snapshot?.window && sessionId ? windows.latest(sessionId, true) : undefined;
    const delivered = latest?.ownerId === owner.id ? latest : undefined;
    const connected = sessionId && opencode.isConnected();
    const fallback = connected && !budget;
    const historyRequest = connected ? opencode.sessionMessages({ sessionId, directory }) : Promise.resolve([]);
    const windowRequest = historyRequest.then((history) => {
      const active = activeWindow(history);
      const live = new Set(active.map((m) => m.info.id));
      const compacted = history.findLastIndex(
        (m) => m.info.role === 'assistant' && m.info.summary && m.info.finish && !m.info.error,
      );
      const reply = history
        .slice(compacted + 1)
        .findLast(
          (m) =>
            live.has(m.info.id) && m.info.role === 'assistant' && !m.info.error && m.info.time.completed !== undefined,
        )?.info;
      const lastUser = active.findLast((m) => m.info.role === 'user')?.info;
      const user = lastUser?.role === 'user' ? lastUser : undefined;
      const model =
        reply?.role === 'assistant' && reply.providerID && reply.modelID
          ? `${reply.providerID}/${reply.modelID}`
          : user?.model
            ? `${user.model.providerID}/${user.model.modelID}`
            : configured;
      return { history, active, live, reply, user, model };
    });
    const catalogRequest = fallback ? opencode.listModels(directory) : Promise.resolve(null);
    const lookup = (model: string | null | undefined) => (model ? nativeBytes(directory, model) : 0);
    const toolRequest = !fallback
      ? 0
      : configured
        ? lookup(configured)
        : windowRequest.then(async (w) => lookup(w.model ?? (await catalogRequest)?.defaultModel));
    const [window, catalog, initialBytes] = await Promise.all([windowRequest, catalogRequest, toolRequest]);
    const { history, active, live, reply, user } = window;
    const model = budget?.model ?? window.model ?? catalog?.defaultModel ?? null;
    const lastRequest = active.findLastIndex((m) => m.info === reply);
    const nativeSent = new Set(
      active
        .slice(0, Math.max(0, lastRequest))
        .filter(hasModelContent)
        .map((m) => m.info.id),
    );
    const w = budget?.window;
    const billed =
      delivered && delivered.window.httpStatus !== null && (delivered.window.httpStatus ?? 0) < 400
        ? billedStep(history, {
            ...delivered.window,
            model: delivered.model,
            after: delivered.after,
            limit: delivered.limit,
          })
        : undefined;
    const legacy = !w && reply?.role === 'assistant' ? reply.tokens : undefined;
    const limit = budget
      ? budget.limit
      : (catalog?.available.find((m) => `${m.providerId}/${m.modelId}` === model)?.inputBudget ?? null);
    const rate = budget?.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN;
    const native = fallback && configured && model !== configured ? await lookup(model) : initialBytes;
    const systemBytes = budget
      ? 0
      : Buffer.byteLength(contextBasePrompt(prompts, user?.agent, owner.kind === 'attempt')) +
        Buffer.byteLength(user?.system ?? '');
    const toolsBytes = budget ? 0 : mcpToolBytes(owner.kind === 'attempt') + native;
    // 有回执时展示当时实际发送的引用；重建才读取此物理会话当前的权限。
    const recall =
      snapshot && !w
        ? recallToolName(owner.kind)
        : connected
          ? await recallTool(owner, sessionId, directory, user?.agent)
          : undefined;
    const subject = { conversationId: owner.id, sessionId: sessionId ?? '' };
    const published =
      connected && sessionId && recall && windows.visible(owner, { sessionId, directory })
        ? (await manager.read(windows.bind(owner, { sessionId, directory }), user?.agent, active)).summary
        : undefined;
    const summary = published
      ? {
          summaryText: published.summaryText,
          uptoMessageId: published.uptoMessageId,
          updatedAt: published.updatedAt,
          model: published.model,
        }
      : null;
    // 进程重启或快照淘汰后只能按当前规则重建，不能把后来发布的摘要冒充历史发送记录。
    let receipt = w ? delivered?.receipt : snapshot?.receipt;
    const pair = delivered?.window;
    if (receipt && pair?.covered && active[pair.covered - 1]?.info.id === pair.last)
      receipt = {
        ...receipt,
        summarized: active
          .slice(0, pair.covered)
          .map((m) => m.info.id)
          .filter((id) => id !== pair.userId),
      };
    const readable = !!w && !!connected && !!recall && !!sessionId && windows.visible(owner, { sessionId, directory });
    const sources = new Map<string, string[]>();
    if (readable && sessionId && owner.kind === 'assistant') {
      const at = windows.bind(owner, { sessionId, directory });
      const checkpoint = windows.read(at).checkpoint;
      if (checkpoint) {
        const allowed = await sourcePolicy(opencode, { sessionId, directory }, user?.agent);
        for (let from = 0; from < checkpoint.through; from += 128) {
          for (const row of windows.list(sessionId, from, Math.min(128, checkpoint.through - from))) {
            const m = active[row.seq - 1];
            if (!m || m.info.id !== row.id || row.disposition === 'restricted') continue;
            const parts = new Set(row.parts.map((p) => p.id));
            sources.set(
              row.id,
              m.parts.flatMap((p) => {
                if (!parts.has(p.id)) return [];
                if (
                  p.type === 'tool' &&
                  allowed(p.tool, p.state.input) &&
                  !(p.state.status === 'completed' && p.state.attachments?.length)
                )
                  return [p.id];
                if (p.type === 'text' && !p.synthetic && !p.ignored && !sensitiveContext.test(p.text)) return [p.id];
                return [];
              }),
            );
          }
        }
      }
    }
    const projection =
      receipt?.pieces?.map((p) => ({
        ...p,
        ...(p.partId && { source: sources.get(p.messageId)?.includes(p.partId) ?? false }),
      })) ?? [];
    // 旧会话缺少发送回执时，只能估计历史体积，不能推断一次并未观测的压缩或发送。
    const reconstructed = !w && !receipt && !!sessionId && (!!summary || canProject(directory));
    const sent = new Set(receipt?.sent);
    const removed = new Set(receipt?.summarized);
    const protectedIds = new Set(receipt?.protected);
    const foldedIds = new Set(receipt?.folded);
    const folded: ContextDetailDTO['folded'] = [];
    const counted = (m: Messages[number]) => {
      const n = historySize([m]);
      return Math.ceil(n.text / rate) + n.media;
    };
    const messages = history.map((m) => {
      const id = m.info.id;
      const archived = !live.has(id);
      const hasSummary = !archived && (removed.has(id) || (!w && id === receipt?.anchor));
      const redacted =
        !!w &&
        (!readable ||
          m.parts.some(
            (p) =>
              (p.type === 'tool' && /_(?:recall|inspect_session_request|check_session_task)$/.test(p.tool)) ||
              (p.type === 'text' &&
                (p.synthetic || sensitiveContext.test(p.text) || p.text.includes('<system-reminder>'))),
          ));
      const fields = redacted ? [] : sources.get(id);
      const parts = m.parts.map((p) => {
        if (archived || hasSummary || !foldedIds.has(p.id) || p.type !== 'tool' || p.state.status !== 'completed')
          return p;
        const reference = referenceText(p, id, recall);
        if (!reference) return p;
        folded.push({
          messageId: id,
          partId: p.id,
          path: safe(String(p.state.input.filePath ?? p.state.title)),
          ...preview(safe(p.state.output)),
          referenceLength: reference.length,
        });
        return { ...p, state: { ...p.state, output: reference } };
      });
      const status = archived
        ? 'archived'
        : hasSummary
          ? 'summarized'
          : parts.some((p, i) => p !== m.parts[i])
            ? 'folded'
            : protectedIds.has(id) || !closed(m) || (!receipt && (m.info.role === 'user' || m.info.summary))
              ? 'protected'
              : 'kept';
      const tokens = counted(m);
      const projectedTokens =
        archived || removed.has(id) || (w && !sent.has(id))
          ? 0
          : !w && id === receipt?.anchor
            ? (budget?.summaryTokens ??
              Math.ceil(Buffer.byteLength(SUMMARY_LABEL + (receipt.summaryText ?? '')) / rate))
            : counted({ ...m, parts });
      const firstText = m.parts.find((p) => p.type === 'text' && !p.ignored);
      const title =
        m.parts.find((p) => p.type === 'tool')?.tool ??
        (firstText?.type === 'text'
          ? safe(authoredText(m.info.role, firstText).text).slice(0, 72)
          : (m.parts.find((p) => p.type !== 'reasoning')?.type ?? m.info.role));
      const actual =
        !w && receipt?.anchor === id && summary && receipt.summaryText === summary.summaryText
          ? SUMMARY_LABEL + safe(receipt.summaryText ?? '')
          : status === 'folded'
            ? body({ ...m, parts })
            : undefined;
      return {
        ...(actual !== undefined && { projectedPreview: preview(actual).preview }),
        id,
        role: m.info.role,
        status,
        tokens,
        projectedTokens,
        // 允许对账当前角色固定的回查工具名。即使可查也不展示回查参数、结果或可重放坐标。
        title: redacted
          ? readable && m.parts.some((p) => p.type === 'tool' && p.tool === recallToolName(owner.kind))
            ? recallToolName(owner.kind)
            : ''
          : safe(title),
        ...(redacted && { redacted: true }),
        ...(fields?.length && { sources: fields }),
        ...preview(redacted ? '' : body(m, !!w)),
        sent: w
          ? sent.has(id)
          : !reconstructed && !budget?.blocked && !archived && (receipt ? sent.has(id) : nativeSent.has(id)),
      } satisfies ContextDetailDTO['messages'][number];
    });
    const raw = historySize(active);
    const historyParts = {
      system: budget?.systemTokens ?? Math.ceil(systemBytes / rate),
      tools: budget ? budget.toolTokens + budget.externalTokens : Math.ceil(toolsBytes / rate),
      dialogue: Math.ceil(raw.dialogue / rate),
      toolOutput: Math.ceil(raw.toolOutput / rate),
      summary: Math.ceil(raw.summary / rate),
      media: raw.media,
    };
    return {
      reconstructed,
      budget,
      ...(w && { lastSent: delivered ? budgetSnapshotSchema.parse(delivered) : null, projection }),
      historyEstimate: Object.values(historyParts).reduce((a, b) => a + b, 0),
      historyParts,
      model,
      limit,
      cacheRead: billed?.cacheRead ?? legacy?.cache.read ?? null,
      measuredInput: billed?.total ?? (legacy ? legacy.input + legacy.cache.read + legacy.cache.write : null),
      managed: !!snapshot || reconstructed || !!summary,
      stopped,
      compactionRequests: history.filter((m) => m.info.role === 'user' && m.parts.some((p) => p.type === 'compaction'))
        .length,
      compactions: history.filter(
        (m) => m.info.role === 'assistant' && m.info.summary && m.info.finish && !m.info.error,
      ).length,
      summary,
      ...(owner.kind === 'assistant' && {
        manual: !sessionId ? ('missing' as const) : connected ? ('ready' as const) : ('offline' as const),
        management: manager.status(
          subject,
          !!summary &&
            !!delivered &&
            delivered.window.httpStatus !== null &&
            (delivered.window.httpStatus ?? 0) < 400 &&
            delivered.receipt.appliedDigest === digest([summary.uptoMessageId, summary.summaryText]),
          published?.model ?? null,
        ),
      }),
      folded,
      messages,
    };
  };
}
