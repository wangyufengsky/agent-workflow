import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import {
  type AssistantConversationDTO,
  AssistantTurnEvent,
  AssistantTurnStatus,
  AttemptKind,
  createTeamAnalysesOp,
  getTeamAnalysisOp,
  ServerEventType,
  type TeamAnalysisDTO,
  TeamAnalysisStatus,
  TeamPeriod,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { teamSearchSchema } from '../apps/web/src/features/team/team-search.ts';
import { renderTemplate } from '../packages/builtin/src/index.ts';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { mcpBody, object } from './assistant-tool-evidence.ts';
import { identityOf, latestTurnId } from './assistant-turn-evidence.ts';
import { approve, completed } from './unified-turn.ts';

type Target = Pick<TeamAnalysisDTO, 'projectId' | 'member' | 'ref' | 'from' | 'to'>;

// 使用团队页实际接受的查询参数。重复参数在路由中是数组，不能任取一项当作有效的分支或日期。
function memberLink(href: string, target: Target) {
  if (!href.startsWith('/team/')) return false;
  const { pathname, searchParams } = new URL(href, 'https://app.invalid');
  const match = /^\/team\/([^/]+)\/members\/([^/]+)\/?$/u.exec(pathname);
  if (!match?.[1] || !match[2]) return false;
  try {
    if (decodeURIComponent(match[1]) !== target.projectId || decodeURIComponent(match[2]) !== target.member)
      return false;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
  if (Object.keys(teamSearchSchema.shape).some((key) => searchParams.getAll(key).length > 1)) return false;
  const search = teamSearchSchema.safeParse(Object.fromEntries(searchParams));
  return (
    search.success &&
    search.data.period === TeamPeriod.Custom &&
    search.data.ref === target.ref &&
    search.data.from === target.from &&
    search.data.to === target.to
  );
}

// 与消息视图用同一个 Markdown/GFM 解析器，代码块、图片、裸路径和链接标题都不是可点击的目标。
const web = createRequire(new URL('../apps/web/package.json', import.meta.url));
const markdown: unknown = web('react-markdown');
const gfm: unknown = web('remark-gfm');

export function linksToMember(text: string, target: Target) {
  assert.ok(object(markdown) && typeof markdown.default === 'function');
  assert.ok(object(gfm) && typeof gfm.default === 'function');
  const hrefs: string[] = [];
  markdown.default({
    children: text,
    remarkPlugins: [gfm.default],
    urlTransform(href: string, key: string, node: { children: { type: string; value?: string }[] }) {
      const visible = node.children.some((child) => child.type === 'element' || child.value?.trim());
      if (key === 'href' && visible && href.startsWith('/team/') && href.includes('/members/')) hrefs.push(href);
      return href;
    },
  });
  return hrefs.length > 0 && hrefs.every((href) => memberLink(href, target));
}

const template = readFileSync(
  new URL('../packages/builtin/prompts/assistant-team-analysis.md', import.meta.url),
  'utf8',
);
const prefix = renderTemplate(template, { snapshot: '' }).trimEnd();

/** 同一成员同一时间范围重算的链接完全相同。只认真实通知的顶层快照，批准回执也可能包含报告 ID。 */
export function isReportNotice(text: string, analysis: TeamAnalysisDTO) {
  // renderTurnContent 用空行拼接多条应用消息，JSON 内报告正文的换行已转义。
  return `\n\n${text}`
    .split(`\n\n${prefix}`)
    .slice(1)
    .some((part) => {
      const snapshot = mcpBody(part.trimStart().split('\n\n', 1)[0]);
      return (
        snapshot?.analysisId === analysis.id &&
        snapshot.status === TeamAnalysisStatus.Succeeded &&
        snapshot.member === analysis.member &&
        snapshot.branch === analysis.ref &&
        snapshot.from === analysis.from &&
        snapshot.to === analysis.to &&
        object(snapshot.report) &&
        snapshot.report.summary === analysis.report?.summary &&
        typeof snapshot.link === 'string' &&
        memberLink(snapshot.link, analysis)
      );
    });
}

export async function approveReport(t: TestApp, db: DatabaseSync, id: string, cardId: string, timeout: number) {
  let after = latestTurnId(db, id);
  const { items } = createTeamAnalysesOp.output.parse(await approve(t, cardId));
  assert.equal(items.length, 1);
  const [started] = items;
  assert.ok(started?.attemptId);
  const attempt = await completed(t, started.attemptId);
  assert.equal(attempt.kind, AttemptKind.TeamAnalysis);
  const { body: analysis } = await t.call(getTeamAnalysisOp, { analysisId: started.id });
  assert.equal(analysis.id, started.id);
  assert.equal(analysis.attemptId, attempt.id);
  assert.equal(analysis.status, TeamAnalysisStatus.Succeeded);
  assert.ok(analysis.report);

  // verifiedReply 在批准之前就开始收集原生步骤和 SSE。先读当前状态，兼容回传早于批准请求返回。
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const ready = (c: AssistantConversationDTO) =>
      c.id === id && !c.busy && c.usage.latest?.source === 'app' && c.usage.latest.id > after;
    const current = t.app.services.assistant.get(id);
    const state = ready(current)
      ? current
      : await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, ready, deadline - Date.now());
    const turn = state.usage.latest;
    assert.ok(turn);
    after = turn.id;
    const identity = identityOf(db, id, turn.id);
    assert.equal(identity.source, 'app');
    assert.equal(identity.status, AssistantTurnStatus.Completed);
    assert.equal(identity.endReason, AssistantTurnEvent.Idle);
    assert.equal(identity.sessionId, sessionId);
    const messages = await t.app.services.opencode.sessionMessages({ sessionId: identity.sessionId, directory });
    const input = messages.find((m) => m.info.role === 'user' && m.info.id === identity.userMessageId);
    assert.ok(input, 'Missing native app message');
    if (!input.parts.some((p) => p.type === 'text' && !p.ignored && isReportNotice(p.text, analysis))) continue;
    const replyIds = messages.flatMap(({ info }) =>
      info.role === 'assistant' && info.parentID === identity.userMessageId ? [info.id] : [],
    );
    return { analysis, turnId: turn.id, replyIds };
  }
  assert.fail('Missing assistant turn for the completed team analysis');
}

export function reportReplies(entries: readonly TranscriptEntry[], replyIds: string[]) {
  // 一个正文片段的后续增量按 partId 归属，只有开头一定带原生消息 ID。
  const parts = new Set(
    entries.flatMap((e) =>
      e.kind === TranscriptEntryKind.Text && e.messageId && replyIds.includes(e.messageId) ? [e.partId] : [],
    ),
  );
  const text = entries.filter((e) => e.kind === TranscriptEntryKind.Text && parts.has(e.partId));
  return visibleAssistantMessages(text).map((message) => message.text);
}
