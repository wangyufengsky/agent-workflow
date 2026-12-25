// 无真实模型。node --test --test-concurrency=1 live/team-evidence.test.ts
import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  createTeamAnalysesOp,
  OPENCODE_ASSISTANT_AGENT,
  TeamPeriod,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { localDate } from '../apps/web/src/features/team/team-search.ts';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { runDeferredTool } from '../packages/server/test/helpers/assistant-tools.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { identityOf } from './assistant-turn-evidence.ts';
import { approveReport, isReportNotice, linksToMember, reportReplies } from './team-evidence.ts';
import { confirmation, conversation, project } from './unified-turn.ts';
import { transcript } from './unified-usage.ts';

const target = {
  projectId: 'p1',
  member: 'zs+dev@corp.com',
  ref: 'release/v1+fix',
  from: '2026-01-01',
  to: '2026-01-30',
};
const href = '/team/p1/members/zs%2Bdev%40corp.com?to=2026-01-30&ref=release%2Fv1%2Bfix&from=2026-01-01&period=custom';
const link = `[本期工作](${href})`;

test('接受同一成员、分支和日期的可点击链接，不约束措辞、参数顺序和等价编码', () => {
  assert.ok(linksToMember(link, target));
  assert.ok(linksToMember(`[项目概览](/team/p1) 或 ${link}`, target));
  assert.ok(linksToMember(`详情见[**这里**][member]。\n\n[member]: <${href.replace('%40', '@')}> "查看"`, target));
  assert.ok(linksToMember(`[分析](${href.replaceAll('&', '&amp;')})`, target));
  for (const wrong of [
    link.replace('p1', 'p2'),
    link.replace('zs%2Bdev', 'other'),
    link.replace('%40', '%2540'),
    link.replace('%40', '%ZZ'),
    link.replace('v1', 'v2'),
    link.replace('custom', 'last_30_days'),
    link.replace('from=2026-01-01&', ''),
    link.replace('01-01', '01-02'),
    link.replace('01-30', '01-31'),
    `[重复日期](${href}&to=2026-01-31)`,
    `[另一人](${href.replace('zs%2Bdev', 'other')}) ${link}`,
    `[](${href})`,
    `[外站](https://example.invalid${href})`,
    `[仅文案${href}](/team)`,
    `[看不到](#${href})`,
    `\`${link}\``,
    `~~~md\n${link}\n~~~`,
    `!${link}`,
    href,
  ])
    assert.equal(linksToMember(wrong, target), false, wrong);
});

test('批准回执、旧轮迟到片段和思考中的正确链接都不能代替本次回复，增量到齐后才通过', () => {
  function piece(messageId: string, seq: number, text: string, offset = 0): TranscriptEntry {
    return { kind: TranscriptEntryKind.Text, seq, ts: seq, messageId, partId: messageId, data: { text, offset } };
  }
  const entries: TranscriptEntry[] = [
    piece('approval', 1, link),
    {
      kind: TranscriptEntryKind.Reasoning,
      seq: 2,
      ts: 2,
      messageId: 'report',
      partId: 'thinking',
      data: { text: link, offset: 0 },
    },
    piece('report', 3, link.slice(0, 15)),
    piece('approval', 4, link),
  ];
  const reply = () => reportReplies(entries, ['report']);
  assert.deepEqual(reply(), [link.slice(0, 15)]);
  assert.equal(linksToMember(reply().join(''), target), false);
  // D104 实际只给第一段写入消息 ID，未归属本次回复的其他增量也不能拼进来。
  entries.push(
    { kind: TranscriptEntryKind.Text, seq: 5, ts: 5, partId: 'approval', data: { text: link, offset: link.length } },
    { kind: TranscriptEntryKind.Text, seq: 6, ts: 6, partId: 'report', data: { text: link.slice(15), offset: 15 } },
  );
  assert.deepEqual(reply(), [link]);
  assert.ok(linksToMember(reply().join(''), target));
});

test('临时 Git 与 SQLite 上批准分析，只取服务端为新报告生成的完成回合及该轮回复', async () => {
  const temp = redirectTmpdir('aw-team-evidence-');
  try {
    const t = await createTestApp();
    const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    try {
      const { projectId, repo } = await project(t);
      const member = 'zs@corp.com';
      await writeFile(join(repo.path, 'a.ts'), 'export const a = 1;\n');
      await repo.git('add', 'a.ts');
      await repo.git('commit', '-q', `--author=Zhang San <${member}>`, '-m', 'feat: a');
      const sha = (await repo.git('rev-parse', 'HEAD')).trim();
      const id = await conversation(t);
      const range = {
        ref: 'main',
        period: TeamPeriod.Custom,
        from: localDate(Date.now() - 86_400_000),
        to: localDate(Date.now()),
      };
      await runDeferredTool(t, id, 'team_analyses_create', { id: projectId, ...range, members: [member] });
      const card = await confirmation(t, id, createTeamAnalysesOp.id);
      const url = `/team/${projectId}/members/${encodeURIComponent(member)}?${new URLSearchParams(range)}`;
      const answer = `新增了模块。[查看](${url})`;
      t.fake.enqueue(
        script().callTool('submit_member_analysis', {
          summary: '新增 a 模块。\n\n仅有一条提交。',
          work_items: [{ title: '模块', description: '常量', commits: [sha] }],
          strengths: [],
          concerns: [],
          findings: [],
        }),
        { agent: 'aw-code-reviewer' },
      );
      t.fake.enqueue(script().text(`已批准。[查看](${url})`), { agent: OPENCODE_ASSISTANT_AGENT });
      t.fake.enqueue(script().text(answer), { agent: OPENCODE_ASSISTANT_AGENT });
      const { analysis, turnId, replyIds } = await approveReport(t, db, id, card.id, 10_000);
      const identity = identityOf(db, id, turnId);
      const prompt = t.fake.prompts.find((p) => p.messageId === identity.userMessageId);
      assert.ok(prompt && isReportNotice(prompt.text, analysis));
      assert.ok(isReportNotice(`已批准\n\n${prompt.text}\n\n其他应用回传`, analysis));
      assert.equal(isReportNotice(prompt.text, { ...analysis, id: 'older' }), false);
      assert.equal(isReportNotice(prompt.text, { ...analysis, member: 'other@corp.com' }), false);
      assert.equal(isReportNotice(prompt.text, { ...analysis, from: '2024-01-01' }), false);
      assert.equal(isReportNotice(prompt.text.replace('"succeeded"', '"failed"'), analysis), false);
      assert.equal(isReportNotice(JSON.stringify({ analysisId: analysis.id, link: url }), analysis), false);
      assert.deepEqual(reportReplies(transcript(t, id), replyIds), [answer]);
      assert.ok(linksToMember(answer, analysis));
    } finally {
      db.close();
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});
