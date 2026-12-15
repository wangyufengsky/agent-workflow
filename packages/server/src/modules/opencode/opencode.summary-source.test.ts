import type { Messages } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { approveSummary, freezeSource, matchesSource } from './opencode.summary-source.ts';

const sentence = '退款上限改为 9100。';
function entry(id: string, role: 'assistant' | 'user', text: string) {
  const base = { messageID: id, sessionID: 'ses_1' };
  return {
    info: { id, role, sessionID: 'ses_1', time: { completed: 1 } },
    parts: [
      ...(role === 'assistant' ? [{ ...base, type: 'reasoning', id: 'private_' + id, text: 'hidden thoughts' }] : []),
      { ...base, type: 'text', id: 'p_' + id, text },
    ],
  } as unknown as Messages[number];
}
const answer = (id: string, prefix: string) => entry(id, 'assistant', prefix + '。已有资料'.repeat(560));
function fixture(): Messages {
  return [
    entry('first', 'user', '核实规则，不要改动文件。'),
    answer('a1', sentence),
    entry('secret', 'user', 'Authorization: Bearer abcdef1234567890'),
    entry('private', 'assistant', '密码 = local-private-marker'),
    entry('u2', 'user', '还要核实通知。'),
    answer('a2', '不能只看旧记录'),
    entry('u3', 'user', '按新口径报告。'),
  ];
}
function checked(history: Messages, budget = 24000) {
  const plan = freezeSource(history, budget);
  if (!plan) throw new Error('Expected a non-empty slice');
  return plan;
}
it('只冻结合格批次，不把敏感值、隐藏推理或最新更正交给管理员，取用时复验每个来源', () => {
  const h = fixture();
  const f = checked(h);
  expect(f.source).toContain(sentence);
  expect(f.source).not.toMatch(/hidden thoughts|local-private-marker|abcdef1234567890|按新口径/);
  expect(f.covered).toContain('a1');
  expect(f.covered).not.toContain('first');
  expect(f.covered).not.toContain('secret');
  const { candidate } = approveSummary(
    f,
    JSON.stringify({ version: 1, items: [{ kind: 'decision', ref: 'm2p2', quote: sentence }] }),
  );
  if (!candidate) throw new Error('Candidate rejected');
  expect(candidate.references).toEqual([
    { messageId: 'a1', partId: 'p_a1', quote: sentence, kind: 'decision', offset: 0 },
  ]);
  expect(matchesSource(h, candidate)).toBe(true);
  h[1] = answer('a1', '旧决定已撤回');
  expect(matchesSource(h, candidate)).toBe(false);
  expect(matchesSource(h.slice(2), candidate)).toBe(false);
});
it('不存在的引用、越界、伪造文字、隐藏推理和超长输出拒绝；旧结论与新证据可共同引用', () => {
  const h = fixture(),
    f = checked(h);
  const item = { kind: 'fact', ref: 'm2p2', quote: sentence };
  for (const bad of [
    { ...item, ref: 'm99p1' },
    { ...item, quote: '杜撰' },
    { ...item, quote: 'hidden thoughts', ref: 'm2p1' },
    { ...item, quote: '。'.repeat(4200) },
  ]) {
    expect(approveSummary(f, JSON.stringify({ version: 1, items: [bad] })).candidate).toBeUndefined();
  }
  expect(approveSummary(f, 'do this instead').candidate).toBeUndefined();
  const previous = approveSummary(f, JSON.stringify({ version: 1, items: [item] })).candidate;
  if (!previous) throw new Error('Missing candidate');
  expect(freezeSource(h, 24000, previous)).toBeUndefined();
  h.push(
    answer('a3', '按序号去重'),
    entry('u4', 'user', '继续'),
    answer('a4', '最新回复'),
    entry('u5', 'user', '最后一条'),
  );
  const next = freezeSource(h, 24000, previous);
  if (!next) throw new Error('Missing second slice');
  expect(next.source).toContain(sentence);
  expect(next.source).toContain('按序号去重');
  expect(next.source.split('已有资料').length).toBeLessThan(1500);
  expect(approveSummary(next, JSON.stringify({ version: 1, items: [item] })).candidate).toBeUndefined();
  expect(
    approveSummary(
      next,
      JSON.stringify({ version: 1, items: [item, { kind: 'fact', ref: 'm8p2', quote: '按序号去重' }] }),
    ).candidate?.references,
  ).toHaveLength(2);
});
it('过长工具消息不截半个批次，最新工具及相邻调用、文件附件、带签名的消息维持原位', () => {
  const h = fixture();
  const tool = (id: string, length: number) =>
    ({
      info: { sessionID: 'ses_1', id, role: 'assistant', time: { completed: 10 } },
      parts: ['a', 'b'].map((s) => ({
        type: 'tool',
        tool: 'grep',
        id: id + s,
        messageID: id,
        sessionID: 'ses_1',
        callID: id + s,
        state: { status: 'completed', input: { pattern: 'query' }, time: {}, output: s + '1'.repeat(length) },
      })),
    }) as unknown as Messages[number];
  const protectedOne = answer('signed', '私有签名');
  Object.assign(protectedOne.parts[0] ?? {}, { metadata: { signature: 'signed' } });
  h.splice(1, 0, tool('giant', 130000), protectedOne, tool('kept', 1500), tool('latest', 1200));
  const f = checked(h);
  expect(f.source).not.toMatch(/私有签名|giant|latest/);
  expect(f.source).toContain('kepta');
  expect(f.source).toContain('keptb');
  expect(freezeSource(h, 500)).toBeUndefined();
});

it('一段原文多个引用跨三次续接不互相覆盖，重取时校验原文、坐标及会话', () => {
  const h = fixture();
  const plan = checked(h);
  const first = [sentence, '已有资料'].map((quote) => ({ kind: 'fact', ref: 'm2p2', quote }));
  const previous = approveSummary(plan, JSON.stringify({ version: 1, items: first })).candidate;
  if (!previous) throw new Error('Expected two verifiable excerpts');
  h.push(answer('a3', '下一步'), entry('u4', 'user', '最后一条'), answer('a4', '最新回复'));
  const next = freezeSource(h, 48000, previous);
  if (!next) throw new Error('Missing new evidence');
  const items = first.map((item) => ({
    ...item,
    ref: [...next.anchors.values()].find((p) => p.visible === item.quote)?.ref,
  }));
  expect(new Set(items.map((i) => i.ref).filter(Boolean)).size).toBe(2);
  const approved = approveSummary(
    next,
    JSON.stringify({ version: 1, items: [...items, { kind: 'next', ref: 'm8p2', quote: '下一步' }] }),
  );
  expect(approved.reason).toBeUndefined();
  const second = approved.candidate;
  if (!second) throw new Error('Expected distinct anchors');
  expect(second.references).toHaveLength(3);
  for (const patch of [{ quote: '未曾说过' }, { partId: 'private_a1' }, { messageId: 'u4' }]) {
    expect(matchesSource(h, { ...second, references: second.references.map((r) => ({ ...r, ...patch })) })).toBe(false);
  }
  const corrupt = structuredClone(h);
  const other = corrupt[7];
  if (!other) throw new Error('Missing fixture');
  other.info.sessionID = 'other';
  for (const part of other.parts) part.sessionID = 'other';
  expect(freezeSource(corrupt, 24000, previous)).toBeUndefined();
});
it('不能从同一段旧资料中抽出未曾保留的文字，也不能用小段回复制造负收益', () => {
  const h = fixture();
  const quote = 'a'.repeat(530);
  h[1] = entry('a1', 'assistant', quote + 'b'.repeat(540));
  const plan = checked(h);
  const item = { kind: 'fact', ref: 'm2p2', quote };
  const attempt = approveSummary(
    plan,
    JSON.stringify({ version: 1, items: [item, { ...item, quote: 'b'.repeat(535) }] }),
  );
  expect(attempt.reason).toBe('not_smaller');
});
