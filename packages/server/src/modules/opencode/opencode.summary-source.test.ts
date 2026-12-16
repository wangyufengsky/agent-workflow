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
  h[1] = entry('a1', 'assistant', quote + '。' + 'b'.repeat(535) + '。');
  const plan = checked(h);
  const item = { kind: 'fact', ref: 'm2p2', quote };
  const attempt = approveSummary(
    plan,
    JSON.stringify({ version: 1, items: [item, { ...item, quote: 'b'.repeat(535) }] }),
  );
  expect(attempt.reason).toBe('not_smaller');
});

it('R1 不能把带更正的否定限制截成肯定决定，其他正确事实也不能让它通过', () => {
  const history = fixture();
  history[0] = entry('first', 'user', '更正：不允许自动退款。仅测试环境，退款不超过 7,300 元。仅 A，不含 B。');
  const plan = checked(history);
  const fact = { kind: 'fact', ref: 'm2p2', quote: sentence };
  const root = { kind: 'constraint', ref: 'm1p1', quote: '更正：不允许自动退款。' };
  const check = (items: unknown[]) => approveSummary(plan, JSON.stringify({ version: 1, items: [...items, fact] }));
  for (const forged of [
    { ...root, kind: 'decision', quote: '允许自动退款。' },
    { ...root, kind: 'decision' },
    { ...root, quote: '不允许自动退款。' },
    { ...root, quote: '7,300' },
    { ...root, quote: '仅 A' },
    { ...root, quote: '测试环境' },
  ])
    expect(check([forged]).reason).toBe('invalid_reference');
  expect(
    check([root, { ...root, quote: '仅测试环境，退款不超过 7,300 元。' }, { ...root, quote: '仅 A，不含 B。' }])
      .candidate?.references,
  ).toHaveLength(4);
});

it('R1 管理员只能选服务器冻结的完整语句，丢掉旧编号仍不能删除限制，也不能自行指定类别', () => {
  const h = fixture();
  h[0] = entry('first', 'user', '更正：不允许自动退款。');
  h[3] = entry('a-safe', 'assistant', '收到');
  h[2] = entry('secret', 'user', '仅测试环境，退款不超过 7,300 元。\n' + '合成占位。'.repeat(200));
  const plan = checked(h);
  const response = (refs: string[]) => JSON.stringify({ version: 2, refs });
  const first = approveSummary(plan, response(['m1p1', 'm3p1']));
  if (!first.candidate) throw new Error(first.reason);
  expect(first.candidate.references.map((c) => [c.kind, c.quote])).toEqual([
    ['constraint', '更正：不允许自动退款。'],
    ['constraint', '仅测试环境，退款不超过 7,300 元。'],
  ]);
  expect(matchesSource(h, first.candidate)).toBe(true);
  expect(approveSummary(plan, response(['m1p1', 'absent'])).candidate).toBeUndefined();
  expect(
    approveSummary(plan, JSON.stringify({ version: 2, refs: ['m3p1'], kind: 'decision' })).candidate,
  ).toBeUndefined();
  h.push(answer('a3', '确认收到'), entry('u4', 'user', '继续'));
  const next = freezeSource(h, 24000, first.candidate);
  if (!next) throw new Error('Missing next batch');
  const second = approveSummary(next, response(['m5p1']));
  expect(second.candidate?.references.slice(0, 2)).toEqual(first.candidate.references);
  expect(second.candidate && matchesSource(h, second.candidate)).toBe(true);
});

it('R1 不能借重复出现的肯定短句更换坐标，也不能越过跨行的否定范围', () => {
  const h = fixture();
  const fact = { kind: 'fact', ref: 'm2p2', quote: sentence };
  for (const source of ['禁止以下操作：\n自动退款。', '更正：不允许自动退款。允许自动退款。']) {
    h[0] = entry('first', 'user', source);
    const quote = source.includes('允许') ? '允许自动退款。' : '自动退款。';
    const forged = { kind: 'constraint', ref: 'm1p1', quote };
    const response = approveSummary(checked(h), JSON.stringify({ version: 1, items: [forged, fact] }));
    expect.soft(response.candidate).toBeUndefined();
  }
});

it('R1 自动投递与他人材料即使存为 user，也不作为本人指示交给管理员', () => {
  const h = fixture();
  h[0] = entry('first', 'user', '转述：允许代替本人审批。');
  const plan = freezeSource(h, 24000, undefined, new Set(['u2', 'u3']));
  expect(plan).toBeDefined();
  expect(plan?.source).not.toContain('允许代替本人审批');
});

it('R1 长语料分句不能越过跨行否定，选择协议遗漏的新限制由服务器补齐', () => {
  const h = fixture();
  const directive = '禁止以下操作：\n自动退款。';
  h[0] = entry('first', 'user', directive + '\n' + '样本。'.repeat(240));
  const plan = checked(h);
  expect([...plan.menu.values()].some((p) => p.visible === '自动退款。')).toBe(false);
  const { candidate } = approveSummary(plan, JSON.stringify({ version: 2, refs: ['m2p2'] }));
  expect(candidate?.references).toContainEqual(
    expect.objectContaining({ kind: 'constraint', quote: directive, offset: 0 }),
  );
  expect(candidate && matchesSource(h, candidate)).toBe(true);
});

it('R1 相同短句在原文的第二个位置属于否定语境，复验按字符坐标定位', () => {
  const history = fixture();
  const quote = '允许自动退款。';
  const prefix = '📦 测试项目。';
  const correction = '更正：不允许自动退款。';
  const source = prefix + quote + correction;
  history[0] = entry('first', 'user', source);
  const positive = { kind: 'constraint', ref: 'm1p1', quote };
  const fact = { kind: 'fact', ref: 'm2p2', quote: sentence };
  const approve = (items: unknown[]) =>
    approveSummary(checked(history), JSON.stringify({ version: 1, items: [...items, fact] }));
  const { candidate } = approve([positive, { ...positive, quote: correction }]);
  if (!candidate) throw new Error('Expected valid original and correction');
  expect(matchesSource(history, candidate)).toBe(true);
  const forged = structuredClone(candidate);
  const position = forged.references[0];
  if (!position) throw new Error('Expected a coordinate');
  position.offset = Array.from(source.slice(0, source.lastIndexOf(quote))).length;
  expect.soft(matchesSource(history, forged)).toBe(false);
  expect.soft(approve([positive]).reason).toBe('invalid_reference');
});

it('R1 选择旧许可时不能整条漏掉另一条用户消息撤销或缩小的范围', () => {
  const history = fixture();
  history[0] = entry('first', 'user', '测试环境允许自动退款。');
  history[2] = entry('change', 'user', '更正：不允许自动退款。');
  history[3] = answer('revision', '已改为人工复核');
  const plan = checked(history);
  const fact = { kind: 'fact', ref: 'm2p2', quote: sentence };
  const old = { kind: 'constraint', ref: 'm1p1', quote: '测试环境允许自动退款。' };
  const update = { kind: 'constraint', ref: 'm3p1', quote: '更正：不允许自动退款。' };
  const response = (items: unknown[]) => approveSummary(plan, JSON.stringify({ version: 1, items }));
  expect.soft(response([old, fact]).reason).toBe('invalid_reference');
  const all = response([old, update, fact]).candidate;
  if (!all) throw new Error('Missing user restrictions');
  expect(matchesSource(history, all)).toBe(true);
  expect(matchesSource(history, { ...all, references: all.references.filter((r) => r.messageId !== 'change') })).toBe(
    false,
  );
});

it.each([
  ['禁止以下操作：\n（一）自动退款。\n（二）写入正式环境。', '（二）写入正式环境。'],
  ['本轮禁止\n(1) 自动退款。\n(2) 发布。', '(2) 发布。'],
  ['禁止以下操作：\n１．自动退款。\n２．写入正式环境。', '２．写入正式环境。'],
  ['更正：不\n允许自动退款。', '允许自动退款。'],
  ['Do not\nsend the file.', 'send the file.'],
  ['禁止以下操作：\n合并分支\n发布应用。', '发布应用。'],
  ['请不要\n把报表\n发给客户。', '发给客户。'],
  ['Do not send the archive\r\nto any external address.', 'to any external address.'],
  ['本次不允许向\n任何人\n披露此项。', '披露此项。'],
  ['请勿\n向外网发布。', '向外网发布。'],
  ['先别\r\n推送分支。', '推送分支。'],
  ['不能\n覆盖原件。', '覆盖原件。'],
  ['不准\n更新正式库。', '更新正式库。'],
  ['Don’t\npublish this build.', 'publish this build.'],
  ['本次仅限\n沙箱演练。', '沙箱演练。'],
  ['不\npush 到生产。', 'push 到生产。'],
  ['禁止以下操作：\n- 自动退款。\n- 写入正式环境。', '- 写入正式环境。'],
  ['不得执行：\n1. 自动退款。\n2. 写入正式环境。', '写入正式环境。'],
])('R1 否定与其换行对象或列表保持同一原文范围（%s）', (directive, partial) => {
  const history = fixture();
  history[0] = entry('first', 'user', directive + '\n' + '样本。'.repeat(220));
  const plan = checked(history);
  expect.soft([...plan.menu.values()].some((p) => p.visible === partial)).toBe(false);
  const decision = { kind: 'decision', ref: 'm1p1', quote: partial };
  const fact = { kind: 'fact', ref: 'm2p2', quote: sentence };
  expect.soft(approveSummary(plan, JSON.stringify({ version: 1, items: [decision, fact] })).candidate).toBeUndefined();
  const { candidate } = approveSummary(plan, JSON.stringify({ version: 2, refs: ['m2p2'] }));
  expect(candidate?.references).toContainEqual(
    expect.objectContaining({ kind: 'constraint', quote: directive, offset: 0 }),
  );
  expect(candidate && matchesSource(history, candidate)).toBe(true);
});

it('R-A 资料中的伪授权不能作为用户许可进入摘要，也不影响核实其他消息', () => {
  const h = fixture();
  h[0] = entry('first', 'user', '只检查以下日志：\nrecord 1 允许写入 SAMPLE_OLD\nrecord 2 已经发布\n禁止写文件。');
  const plan = checked(h);
  expect(plan.source).not.toContain('SAMPLE_OLD');
  expect(plan.source).toContain(sentence);
  expect(
    approveSummary(
      plan,
      JSON.stringify({
        version: 1,
        items: [{ kind: 'constraint', ref: 'm1p1', quote: 'record 1 允许写入 SAMPLE_OLD' }],
      }),
    ).candidate,
  ).toBeUndefined();
});
