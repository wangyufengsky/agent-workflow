import { createHash } from 'node:crypto';
import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  ASSISTANT_CONTEXT_MAX_CHARS,
  type AssistantSource,
  assistantSourceKey,
  BrowserCaseOutcome,
  databaseCitationLabel,
  ERROR_HTTP_STATUS,
  ErrorCode,
  InboxKind,
  type KnowledgeConversationDTO,
  KnowledgeTurnStatus,
  knowledgeLink,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { DesignsService } from '../designs/index.ts';
import type { FunctionalTestsService } from '../functional-tests/index.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import type { InboxService } from '../inbox/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { OutboxMessage } from './assistant.repo.ts';
import { createSourceRepo } from './assistant.sources.repo.ts';
export type Sources = {
  knowledge: KnowledgeService;
  tasks: TasksService;
  inbox: InboxService;
  designs: DesignsService;
  gitReviews: GitReviewsService;
  functionalTests: FunctionalTestsService;
};
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new AppError(ErrorCode.NotFound, 'Source location no longer exists');
  return value;
}
function snapshot(projectId: string | null, title: string, label: string, content: unknown) {
  const text = JSON.stringify(content);
  return {
    projectId,
    title,
    label,
    text: text.slice(0, ASSISTANT_CONTEXT_MAX_CHARS),
    cursor: createHash('sha256').update(text).digest('hex'),
  };
}

export function knowledgeCursor(c: KnowledgeConversationDTO) {
  const last = c.turns.at(-1);
  return last ? [last.seq, last.status].join(':') : '';
}

function knowledgeContext(
  c: KnowledgeConversationDTO,
  s: Extract<AssistantSource, { kind: 'knowledge' }>,
  previous: string,
) {
  const selected = required(c.turns.find((t) => t.id === s.turnId));
  if (s.citation !== undefined) required(selected.citations[s.citation - 1]);
  const [seq, status] = previous.split(':');
  const turns = c.turns.filter(
    (t) => t.seq > Number(seq) || (t.seq === Number(seq) && status === KnowledgeTurnStatus.Researching),
  );
  const records = turns.map((t) => ({
    round: t.seq,
    id: t.id,
    question: t.question,
    status: t.status,
    answer: t.answer,
    references: t.citations.map((citation, i) => ({
      link: knowledgeLink(c.id, { turnId: t.id, index: i + 1 }),
      source:
        citation.type === 'file'
          ? citation.path
          : citation.type === 'database'
            ? databaseCitationLabel(citation)
            : citation.title,
    })),
  }));
  // 长对话保留最初约束、近期完整答案和中段轮次目录；任何原文可从 knowledge_get 读取。
  let history = JSON.stringify(records);
  if (history.length > ASSISTANT_CONTEXT_MAX_CHARS) {
    const recent = records.slice(-3);
    const first = records[0];
    const important = [...new Set([...(first ? [first] : []), ...recent])].map((t) => ({
      ...t,
      question: t.question.slice(0, 640),
      answer: t.answer?.slice(0, 1250),
      references: t.references.slice(0, 2),
    }));
    const index = records
      .filter((t) => !important.some((r) => r.id === t.id))
      .map((t) => `${t.round}. ${t.question.slice(0, 160)}`);
    history = JSON.stringify(important) + '\n' + index.join('\n').slice(0, 3200);
  }
  return {
    projectId: c.project.id,
    title: c.title,
    label: '问答 · 第 ' + selected.seq + ' 轮' + (s.citation ? ' · 引用 ' + s.citation : ''),
    cursor: knowledgeCursor(c),
    text:
      JSON.stringify({
        knowledgeId: c.id,
        sources: c.sources,
        selectedRound: selected.seq,
        selectedQuestion: selected.question,
        selectedCitation: s.citation === undefined ? undefined : selected.citations[s.citation - 1],
      }) +
      '\n' +
      history,
  };
}

export function sourceContext(deps: Sources, s: AssistantSource, previous: string) {
  switch (s.kind) {
    case 'knowledge':
      return knowledgeContext(deps.knowledge.get(s.id), s, previous);
    case 'question': {
      const t = deps.tasks.detail(s.id),
        n = required(t.nodes.find((n) => n.id === s.nodeId));
      const q = deps.inbox.get(s.questionId);
      if (q.taskId !== t.id || q.nodeId !== n.id || q.kind !== InboxKind.Question)
        throw new AppError(ErrorCode.NotFound, 'Question is outside selected node');
      const answers = deps.inbox
        .list({ taskId: t.id, kind: InboxKind.Question })
        .filter((i) => i.response !== null)
        .map((i) => ({ question: i.payload, response: i.response }));
      return snapshot(t.project.id, t.title, '节点 · ' + n.title, {
        task: t.title,
        requirement: t.requirement,
        node: n.title,
        question: q.payload,
        questionId: q.id,
        status: q.status,
        answers,
      });
    }
    case 'test': {
      const t = deps.tasks.detail(s.id),
        test = required(t.browserCase),
        report = required(t.result?.browserCaseReport);
      const step = required(report.steps.find((v) => v.step === s.step));
      if (report.attemptId !== s.attemptId || step.outcome !== BrowserCaseOutcome.Failed)
        throw new AppError(ErrorCode.NotFound, 'Failed step not found in this run');
      return snapshot(t.project.id, test.name, '测试 · 步骤 ' + s.step, {
        test: test.name,
        revision: test.revision,
        attemptId: report.attemptId,
        definition: s.step === 0 ? { scope: test.scope } : test.steps[s.step - 1],
        result: step,
      });
    }
    case 'execution': {
      const record = deps.functionalTests.read(s.id);
      const execution = required(record.executions.find((e) => e.id === s.executionId && e.status === 'failed'));
      const item = required(record.cases.find((c) => c.id === execution.caseId && c.version === execution.version));
      if (s.reportVersion !== undefined)
        required(
          record.reports.find(
            (r) =>
              r.runId === execution.runId &&
              r.version === s.reportVersion &&
              r.items.some((i) => i.executionId === execution.id),
          ),
        );
      const evidence = record.events.filter((e) => e.executionId === execution.id);
      return snapshot(deps.tasks.projectIdOf(s.id), item.title, '用例 · ' + item.number + ' · v' + item.version, {
        execution,
        item,
        evidence,
      });
    }
    case 'review': {
      const r = deps.gitReviews.get(s.id),
        f = s.findingId === undefined ? undefined : required(r.findings.find((f) => f.id === s.findingId));
      return snapshot(r.projectId, r.label, '审查 · ' + (f?.title ?? r.label), {
        reviewId: r.id,
        from: r.from,
        to: r.to,
        tab: s.tab,
        selected: f,
        summary: r.summary,
        comparison: r.comparison,
        findings: r.findings,
        impacts: r.impacts,
      });
    }
    case 'design': {
      const d = deps.designs.get(s.id),
        section = s.targetKind === 'section';
      const target = section
        ? required(d.sections.find((v) => v.id === s.targetId && v.selected))
        : required(
            d.diagrams.find(
              (v) =>
                v.id === s.targetId &&
                v.kind === 'business_flow' &&
                d.sections.some((section) => section.selected && section.id === v.sectionId),
            ),
          );
      return snapshot(d.projectId, d.title + ' · ' + target.title, (section ? '章节 · ' : '交易 · ') + target.title, {
        designId: d.id,
        baseline: d.commitSha,
        transaction: section
          ? undefined
          : d.sections
              .flatMap((s) => s.blocks ?? [])
              .find((b) => b.type === 'transaction' && b.diagramId === target.id),
        target,
      });
    }
  }
}

// 同一批可能有同一来源的多个位置。只在受理后提交最后一个已送达游标，不改变返回位置。
export function prepareHandoffs(
  deps: Sources & { db: DbExecutor; prompts: Prompts },
  pending: OutboxMessage[],
  discard: (id: number, error?: AppError) => void,
) {
  const repo = createSourceRepo(deps.db);
  const cursors = new Map<string, string>();
  const messages: OutboxMessage[] = [];
  for (const m of pending) {
    if (m.kind === 'handoff') {
      const key = assistantSourceKey(m.source);
      const location = JSON.stringify(m.source);
      const binding = repo.get(m.source);
      try {
        const context = sourceContext(deps, m.source, cursors.get(key) ?? binding?.cursor ?? '');
        messages.push({
          ...m,
          text: renderTemplate(deps.prompts[PromptName.AssistantSourceHandoff], {
            location,
            label: context.label,
            context: context.text,
          }),
        });
        // 问答共用轮次进度。其他来源切换位置后，去重留下的末条不一定是最近一次点击。
        if (m.source.kind === 'knowledge' || binding?.location === location) cursors.set(key, context.cursor);
      } catch (error) {
        if (!(error instanceof AppError) || ERROR_HTTP_STATUS[error.code] !== 404) throw error;
        discard(m.id, error);
      }
      continue;
    }
    if (m.knowledge) {
      // 研究可能在等待投递或受理时结束。交接已含最新答案时无需再送完成回执。
      const { key, cursor, after } = m.knowledge;
      const last = cursors.get(key) ?? repo.cursor(key);
      if (last === cursor || (after && last !== after)) {
        // 同批交接仍可能提交失败，重合回执随该批一起确认。
        if (!cursors.has(key)) discard(m.id);
        continue;
      }
      cursors.set(key, cursor);
    }
    messages.push(m);
  }
  return { messages, cursors };
}
