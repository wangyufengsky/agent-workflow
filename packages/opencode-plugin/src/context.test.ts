import { SETTING_DEFAULTS } from '@aw/shared';
import {
  compactionBudget,
  estimatedTokens,
  filterCompacted,
  historyBytes,
  historySize,
  isOverflow,
  type Messages,
  projectWindow,
  prune,
  SUMMARY_LABEL,
  selectCompactionBoundary,
} from '@aw/shared/context';
import { expect, it } from 'vitest';

function user(id: string, text = id): Messages[number] {
  return {
    info: {
      id,
      role: 'user',
      sessionID: 's',
      time: { created: 0 },
      agent: 'build',
      model: { providerID: 'p', modelID: 'm' },
    },
    parts: [{ type: 'text', text, id: `p${id}`, sessionID: 's', messageID: id }],
  };
}

function step(id: string, size = 2000, tool = 'bash', path = '/repo/code.ts', input = 0): Messages[number] {
  return {
    info: {
      id,
      role: 'assistant',
      sessionID: 's',
      time: { created: 1, completed: 2 },
      parentID: 'u',
      cost: 0,
      mode: 'build',
      agent: 'build',
      path: { cwd: '.', root: '.' },
      modelID: 'm',
      providerID: 'p',
      tokens: { input, output: 30, reasoning: 0, cache: { read: input && 3, write: input && 2 } },
    },
    parts: [
      {
        id: `p${id}`,
        type: 'tool',
        tool,
        callID: `call${id}`,
        sessionID: 's',
        messageID: id,
        state: {
          status: 'completed',
          metadata: {},
          title: tool,
          input: { filePath: path },
          output: 'x'.repeat(size),
          time: { start: 1, end: 2 },
        },
      },
    ],
  };
}

it('模型窗口、预留上下限与溢出边界，账单包含缓存且优先于估算', () => {
  expect(compactionBudget()).toEqual({ outputReserve: 8192, compactionReserve: 19200, usableContext: 100608 });
  expect(compactionBudget(200000, 64000)).toEqual({
    outputReserve: 32000,
    compactionReserve: 20000,
    usableContext: 148000,
  });
  expect(compactionBudget(9000, 2000).usableContext).toBe(8000);
  const latest = step('latest', 2, 'bash', '', 7995);
  const recent = [step('previous', 60000, 'bash', '', 10000), latest];
  // 7995 非缓存输入与 5 缓存输入只涵盖上一步发出的内容。最新工具结果要到本步才发送。
  const resumed = 8000 + estimatedTokens([latest]);
  expect(isOverflow(recent, resumed)).toBe(true);
  expect(isOverflow(recent, resumed + 1)).toBe(false);
  const fresh = [user('u', '历史'.repeat(5000))];
  expect(isOverflow(fresh, Math.ceil(historyBytes(fresh) / 4))).toBe(true);
  expect(isOverflow(fresh, estimatedTokens(fresh) + 1)).toBe(false);
  expect(projectWindow([latest], resumed).overflow).toBe(true);
  expect(projectWindow([latest], resumed + 1).overflow).toBe(false);
  const withNewInput = [...recent, ...fresh];
  const total = 8000 + estimatedTokens([latest, ...fresh]);
  expect(projectWindow(withNewInput, 8001).overflow).toBe(true);
  expect(projectWindow(withNewInput, total).overflow).toBe(true);
  expect(projectWindow(withNewInput, total + 1).overflow).toBe(false);
});

it('同模型冷启动仅在账单上加未发送的正文与图片，已计量的历史、工具和不可见消息不重算', () => {
  const last = step('last', 100, 'bash', '', 4995);
  const billed = [user('u', 'old'.repeat(24000)), last];
  const failed = step('error', 40000);
  if (failed.info.role !== 'assistant') throw new Error('Expected assistant');
  failed.info.error = { name: 'UnknownError', data: { message: 'failed' } };
  failed.parts = user('error', 'hidden'.repeat(5000)).parts;
  const ignored = user('hidden', 'hidden'.repeat(5000));
  const part = ignored.parts[0];
  if (part?.type !== 'text') throw new Error('Expected text');
  part.ignored = true;
  const prefix = [...billed, failed, ignored];
  const follow = user('follow', '继续');
  const photos = user('photos', '对照图片');
  for (const id of ['a', 'b']) {
    photos.parts.push({
      type: 'file',
      id,
      sessionID: 's',
      messageID: 'photos',
      mime: 'image/png',
      url: `data:image/png;base64,${'AAAA'.repeat(30000)}`,
    });
  }
  const overflow = (newer: Messages, limit: number) =>
    projectWindow([...prefix, ...newer], limit, undefined, undefined, undefined, 4000).overflow;
  expect(overflow([follow], 8000)).toBe(false);
  expect(overflow([follow, photos], 8000)).toBe(true);
  const total = 5000 + estimatedTokens([last, follow, photos]);
  expect(overflow([follow, photos], total)).toBe(true);
  expect(overflow([follow, photos], total + 1)).toBe(false);
});

it('冷启动与热续跑都只补上次模型返回的可见内容，包含尚未发给模型的工具截图', () => {
  const first = user('u');
  const picture = {
    type: 'file',
    id: 'shot',
    sessionID: 's',
    messageID: 'u',
    mime: 'image/png',
    url: 'data:image/png;base64,AAAA',
  } as const;
  first.parts.push(picture);
  const answer = step('reply', 100, 'browser_screenshot', '', 5995);
  const tool = answer.parts[0];
  if (tool?.type !== 'tool' || tool.state.status !== 'completed' || answer.info.role !== 'assistant')
    throw new Error('Missing completed tool');
  tool.state.attachments = [{ ...picture, messageID: 'reply' }];
  // 用量中的推理和输出不代表下轮可见的上下文，实际留下的正文和回执各计一次。
  answer.info.tokens.output = 4200;
  answer.info.tokens.reasoning = 3000;
  answer.parts.push({ type: 'text', text: '截图见附件', id: 'text', sessionID: 's', messageID: 'reply' });
  const sent = { anchor: null, size: historySize([first]), ratio: 4 };
  for (const previous of [undefined, sent]) {
    for (const tail of [[], [user('next', '继续')]]) {
      const added = [answer, ...tail];
      const limit = 6000 + estimatedTokens(added);
      const projected = (usable: number) =>
        projectWindow([first, ...added], usable, undefined, undefined, previous, 1200);
      expect(projected(limit).overflow).toBe(true);
      expect(projected(limit + 1).overflow).toBe(false);
    }
  }
});

it('新选与取消内置指南只调整当轮系统提示差额，同一材料跨轮不重复扣减', () => {
  const first = user('u');
  const answer = step('reply', 10, 'read', '', 6995);
  const next = user('more', '继续');
  if (first.info.role !== 'user' || next.info.role !== 'user') throw new Error('Missing user');
  const expanded = `core${'A'.repeat(6000)}`;
  const messages = [first, answer, next];
  const sent = { anchor: null, size: historySize([first]), ratio: 4 };
  for (const previous of [undefined, sent]) {
    first.info.system = 'core';
    next.info.system = expanded;
    const overflow = (limit: number) => projectWindow(messages, limit, undefined, undefined, previous, 1900).overflow;
    expect(overflow(8000)).toBe(true);
    first.info.system = expanded;
    expect(overflow(8000)).toBe(false);
    next.info.system = 'core';
    expect(overflow(6500)).toBe(false);
  }
});

it('重启后常规裁剪不会把仍有余量的账单变成超窗', () => {
  const old = [user('u', 'x'.repeat(32000)), step('old', 24000), step('keep', 12800)];
  const prefix = [...old, user('next'), step('last', 100, 'read', '', 4995)];
  const { overflow, receipt } = projectWindow([...prefix, user('more', '继续')], 8000);
  expect(receipt.folded).toEqual(['pold']);
  expect(overflow).toBe(false);
});

it('交接后的新账单只补后续输入，保留尾段里交接前的账单不参与计算', () => {
  const handoff = { id: 'h', boundaryMessageId: 'a', summaryText: '继续', createdAt: 3 };
  const kept = [user('u'), step('a'), user('v'), step('retained', 200, 'read', '', 9000)];
  const more = user('next', 'x'.repeat(12000));
  expect(projectWindow([...kept, more], 8000, undefined, handoff).overflow).toBe(false);
  const after = step('after', 100, 'bash', '', 4995);
  if (after.info.role !== 'assistant') throw new Error('Expected assistant');
  after.info.time.completed = 4;
  const total = 5000 + estimatedTokens([after, more]);
  expect(projectWindow([...kept, after, more], total, undefined, handoff).overflow).toBe(true);
  expect(projectWindow([...kept, after, more], total + 1, undefined, handoff).overflow).toBe(false);
});

it('同模型切角色，冷启动按当前可见工具重算，有上次投影时仍只计工具差额', () => {
  const first = user('u');
  const answer = step('reply', 100, 'read', '', 8495);
  const next = user('next', 'x'.repeat(2400));
  if (answer.info.role !== 'assistant' || next.info.role !== 'user') throw new Error('Expected two turns');
  next.info.agent = 'readonly';
  const messages = [first, answer, next];
  expect(projectWindow(messages, 8000, undefined, undefined, undefined, 1000).overflow).toBe(false);
  const sent = { anchor: null, size: historySize([first]), ratio: 4, toolDelta: -2000 };
  expect(projectWindow(messages, 8000, undefined, undefined, sent, 7600).overflow).toBe(false);
  expect(projectWindow(messages, 8000, undefined, undefined, { ...sent, toolDelta: -100 }, 1000).overflow).toBe(true);
  answer.info.tokens.input = 995;
  next.info.agent = 'writer';
  expect(projectWindow(messages, 8000, undefined, undefined, undefined, 7600).overflow).toBe(true);
  // 未记录 agent 的旧回复不能仅根据 mode 推测权限发生变化。
  const legacy = structuredClone(answer);
  Reflect.deleteProperty(legacy.info, 'agent');
  expect(projectWindow([first, legacy, next], 8000, undefined, undefined, undefined, 7600).overflow).toBe(false);
  // 同一条用户请求已由其他角色完成，尚无新一轮，已有账单仍然有效。
  if (first.info.role !== 'user') throw new Error('Expected user');
  first.info.agent = 'another';
  expect(projectWindow([first, answer], 8000, undefined, undefined, undefined, 7999).overflow).toBe(false);
});

it('大窗口和另设输入上限的模型都在输入用量达到 90% 前预留交接空间', () => {
  expect(compactionBudget(262144, 8192).usableContext).toBeLessThanOrEqual((262144 - 8192) * 0.9);
  expect(compactionBudget(128000, 8192, 32000).usableContext).toBeLessThanOrEqual(28800);
});

it('裁剪已释放足够空间时，不以旧回复的超窗账单触发压缩', () => {
  const messages = [
    user('a'),
    step('old', 24000),
    step('protected', 12800),
    user('b'),
    step('b1'),
    user('c'),
    step('c1', 100, 'bash', '', 8000),
  ];
  expect(estimatedTokens(messages)).toBeGreaterThan(8000);
  const { projected, receipt, overflow } = projectWindow(messages, 8000);
  expect(receipt.folded).toEqual(['pold']);
  expect(estimatedTokens(projected)).toBeLessThan(8000);
  expect(overflow).toBe(false);
});

it('交接后保留的回复仍有旧账单，只有新投影超窗才需要再次压缩', () => {
  const messages = [user('a'), step('old', 36000), user('b'), step('b1', 100, 'bash', '', 8000), user('c')];
  const handoff = { id: 'h', boundaryMessageId: 'old', summaryText: '交接', createdAt: 3 };
  const { projected, receipt, overflow } = projectWindow(messages, 8000, undefined, handoff);
  expect(estimatedTokens(projected)).toBeLessThan(8000);
  expect(overflow).toBe(false);
  expect(receipt.summarized).toEqual(['a']);
  expect(receipt.anchor).toBe('old');
  const next = [...messages, step('large', 36000)];
  expect(projectWindow(next, 8000, undefined, handoff).overflow).toBe(true);
});

it('交接后用新账单和本步工具增量判断，已有裁剪只扣除本次新释放的部分', () => {
  const handoff = { id: 'h', boundaryMessageId: 'old', summaryText: '交接', createdAt: 1 };
  const prefix = [user('a'), step('old'), user('u'), step('bulk', 16000), step('retained', 2000)];
  const previous = projectWindow(prefix, 8000, undefined, handoff);
  expect(previous.receipt.folded).toEqual(['pbulk']);
  const next = [...prefix, step('page', 2000, 'read', '', 7700)];
  const sent = { anchor: 'old', size: historySize(previous.projected), ratio: 4 };
  expect(projectWindow(next, 8000, undefined, handoff, sent).overflow).toBe(true);
  expect(projectWindow(next, 8000, undefined, { ...handoff, createdAt: 3 }, sent).overflow).toBe(false);
});

it('裁剪旧工具输出保持调用和原文，跳过最近两轮、技能、规则和保护区', () => {
  expect(SETTING_DEFAULTS['ai.contextEngine']).toBe(true);
  const messages = [
    user('u'),
    step('old', 8000, 'grep'),
    step('skill', 12000, 'skill'),
    step('rule', 12000, 'read', '/repo/AGENTS.md'),
    step('protect', 12800),
    user('v'),
    step('b'),
    user('w'),
    step('c'),
  ];
  const original = structuredClone(messages);
  const tool = 'agent-workflow-app_recall';
  const { projected, receipt } = projectWindow(messages, 8000, tool);
  expect(receipt.folded).toEqual(['pold']);
  expect(projected[1]?.parts[0]).toMatchObject({
    callID: 'callold',
    state: {
      status: 'completed',
      output: '[Old tool result cleared; messageId=old partId=pold. Call agent-workflow-app_recall if needed.]',
    },
  });
  expect(projected.slice(2)).toEqual(original.slice(2));
  expect(messages).toEqual(original);
});

it('不足最小释放量时只在紧急路径裁剪，没有回查工具时不用虚构的引用', () => {
  const messages = [step('old'), step('recent', 12800), user('b'), user('c')];
  expect(prune(messages, 8000)).toBe(messages);
  expect(prune(messages, 8000, undefined, true)[0]?.parts[0]).toMatchObject({
    state: { output: '[Old tool result cleared]' },
  });
  expect(prune(messages, 128000, undefined, true)).toBe(messages);
});

it('未完成工具不计入阈值，工具提醒和加载的规则保持原样', () => {
  const protectedSteps = [
    read('reminder', undefined, [], { output: `<system-reminder>${'rule'.repeat(500)}` }),
    read('failed', undefined, [], { status: 'error', error: 'read failed' }),
    read('pending', undefined, [], { status: 'running' }),
    read('nested', undefined, ['/repo/CLAUDE.md']),
    read('attachment', undefined, [], { attachments: [{ mime: 'image/png', url: 'data:image/png;base64,AA' }] }),
  ] as unknown as Messages;
  const messages = [...protectedSteps, step('protect', 12800), user('b'), user('c')];
  expect(prune(messages, 8000, undefined, true)).toBe(messages);
});

it('手动保留最新轮，单轮交接到其最后完成消息，自动按窗口保留多轮', () => {
  const single = [user('a'), step('last')];
  const three = [...single, user('b'), step('2'), user('c'), step('3')];
  expect(selectCompactionBoundary(single, 8000, 'manual')).toBe(1);
  expect(selectCompactionBoundary(three, 8000, 'manual')).toBe(3);
  expect(selectCompactionBoundary(three, 8000, 'auto')).toBe(1);
  const unfinished = step('running');
  if (unfinished.info.role === 'assistant') delete unfinished.info.time.completed;
  expect(selectCompactionBoundary([...single, unfinished], 8000, 'manual')).toBe(1);
  expect(selectCompactionBoundary([], 8000, 'manual')).toBe(-1);
});

it('超长单轮先清理前面步骤，仍太大时保留最后一次完整并行批次', () => {
  const last = step('parallel');
  last.parts.push(...step('second').parts.map((part) => ({ ...part, messageID: 'parallel' })));
  const messages = [user('u', 'a'.repeat(20000)), step('old', 35000), last];
  const projected = prune(messages, 8000);
  expect(projected[1]?.parts[0]).toMatchObject({ state: { output: '[Old tool result cleared]' } });
  expect(projected[2]).toEqual(last);
  expect(selectCompactionBoundary(messages, 8000, 'auto')).toBe(1);
  const tail = filterCompacted(messages, { id: '1', boundaryMessageId: 'old', summaryText: 'handoff' });
  expect(tail.map((m) => m.info.role)).toEqual(['user', 'assistant']);
  expect(tail[0]?.parts).toMatchObject([{ text: `${SUMMARY_LABEL}handoff` }]);
  expect(tail[1]?.parts).toEqual(last.parts);
  expect(selectCompactionBoundary([user('a'), step('giant', 48000)], 8000, 'auto')).toBe(1);
});

it('长工具流裁剪最早一批时，近期回查与后续步骤都能继续使用', () => {
  const steps = [user('u'), step('bulk', 10000), step('later'), step('page', 200, 'recall'), step('last', 600)];
  const view = prune(steps, 8000, 'recall');
  expect(view[1]?.parts[0]).toMatchObject({ state: { output: expect.stringContaining('Call recall') } });
  expect(view.slice(2)).toEqual(steps.slice(2));
});

it('连续交接以用户消息开头且角色交替，只保留一份摘要和未修改的尾部，忽略失效边界', () => {
  const messages = [user('a'), step('z'), user('b'), step('y'), user('c'), step('x'), user('d')];
  const original = structuredClone(messages);
  for (const [i, id] of ['z', 'y', 'x'].entries()) {
    const projected = filterCompacted(messages, { id, boundaryMessageId: id, summaryText: `handoff ${id}` });
    const roles = projected.map((m) => m.info.role);
    expect(roles[0]).toBe('user');
    expect(roles.every((role, index) => role !== roles[index + 1])).toBe(true);
    expect(projected[0]?.parts).toMatchObject([{ text: 'Continue from the handoff summary below.' }]);
    expect(projected[1]?.info).toMatchObject({ role: 'assistant', summary: true, parentID: projected[0]?.info.id });
    expect(projected[1]?.parts).toMatchObject([{ text: `${SUMMARY_LABEL}handoff ${id}` }]);
    expect(projected.slice(2)).toEqual(original.slice(2 * (i + 1)));
  }
  const only = filterCompacted(messages, { id: 'end', boundaryMessageId: 'd', summaryText: 'done' });
  expect(only).toMatchObject([{ info: { role: 'user' }, parts: [{ text: `${SUMMARY_LABEL}done` }] }]);
  expect(filterCompacted(messages, { id: '1', boundaryMessageId: 'absent', summaryText: '-' })).toBe(messages);
  expect(messages).toEqual(original);
});

function read(id: string, path = '/repo/large.txt', loaded: string[] = [], state: Record<string, unknown> = {}) {
  const metadata = { loaded, display: { type: 'file', path } };
  return {
    info: { id, role: 'assistant', sessionID: 's', time: { completed: 1 } },
    parts: [
      {
        type: 'tool',
        tool: 'read',
        id: `p${id}`,
        messageID: id,
        sessionID: 's',
        callID: `c${id}`,
        state: {
          status: 'completed',
          input: { filePath: path },
          metadata,
          output: 'evidence'.repeat(300),
          time: { start: 0, end: 1 },
          ...state,
        },
      },
    ],
  };
}

it('用户命令的上下文只计展开后的正文，原始附件及同一条消息中的忽略片段不触发提前交接', () => {
  const command = '核实当前项目'.repeat(1000);
  const shown = user('cmd', command);
  const raw = structuredClone(shown);
  raw.parts.push({
    type: 'file',
    id: 'command',
    sessionID: 's',
    messageID: 'cmd',
    mime: 'text/plain',
    filename: 'context.txt',
    url: `data:text/plain;base64,${Buffer.from(command).toString('base64')}`,
  });
  raw.parts.push({
    type: 'text',
    id: 'old',
    sessionID: 's',
    messageID: 'cmd',
    ignored: true,
    text: 'ignored'.repeat(5000),
  });
  expect(projectWindow([shown], 8000).overflow).toBe(false);
  expect(projectWindow([raw], 8000).overflow).toBe(false);
  expect(historySize([raw])).toEqual(historySize([shown]));
  expect(historySize([raw]).dialogue).toBeGreaterThanOrEqual(Buffer.byteLength(command));
});

it('内联图片按张估算，直接附件和工具截图的预算独立于 base64 长度', () => {
  const estimate = (encoded: string, tool: boolean, count = 1, output = '') => {
    const image = { type: 'file', mime: 'image/png', url: `data:image/png;base64,${encoded}` };
    const files = Array.from({ length: count }, () => image);
    const parts = tool ? read('shot', undefined, [], { attachments: files, output }).parts : files;
    return historyBytes([{ info: { role: tool ? 'assistant' : 'user' }, parts }] as unknown as Messages);
  };
  for (const tool of [true, false]) {
    const one = estimate('AAAA', tool);
    expect(estimate('AAAA'.repeat(102400), tool)).toBe(one);
    expect(estimate('AAAA', tool, 2) - one).toBeGreaterThan(100);
  }
  expect(estimate('AAAA', true, 1, 'a'.repeat(10000)) - estimate('AAAA', true)).toBe(10000);
});

it('原生摘要保留尾段时忽略交接前的大额账单，新的工具账单仍会触发压缩', () => {
  const summary = step('handoff', 1);
  if (summary.info.role !== 'assistant') throw new Error('Missing assistant');
  summary.info.summary = true;
  summary.info.finish = 'stop';
  summary.info.time.completed = 3;
  const active = [user('compact'), summary, user('retained'), step('old', 100, 'bash', '', 9000), user('continue')];
  expect(projectWindow(active, 8000).overflow).toBe(false);
  const next = step('new', 100, 'bash', '', 9000);
  if (next.info.role !== 'assistant') throw new Error('Missing assistant');
  next.info.time.completed = 4;
  expect(projectWindow([...active, next], 8000).overflow).toBe(true);
});

it('无回执的历史窗口包含本轮固定定义，上次用量只补工具集合变化，区分未报告与零值', () => {
  const dialog = [user('u')];
  const size = estimatedTokens(dialog);
  expect(projectWindow(dialog, size + 100, undefined, undefined, undefined, 100).overflow).toBe(true);
  expect(projectWindow(dialog, size + 100, undefined, undefined, undefined, 99).overflow).toBe(false);
  expect(projectWindow(dialog, size + 100, undefined, undefined, undefined, size + 101).overflow).toBe(false);
  const prior = [...dialog, step('a', 0, 'read', 'a', 2995)];
  const sent = { anchor: null, size: historySize(prior), ratio: 4 };
  expect(projectWindow(prior, 3200, undefined, undefined, { ...sent, toolDelta: 200 }, 3000).overflow).toBe(true);
  expect(projectWindow(prior, 3200, undefined, undefined, { ...sent, toolDelta: 199 }, 3000).overflow).toBe(false);
  expect(projectWindow(prior, 2100, undefined, undefined, { ...sent, toolDelta: -1000 }, 9000).overflow).toBe(false);
  const zero = step('zero', 8);
  const bound = estimatedTokens([zero]);
  expect(isOverflow([...dialog, zero], bound)).toBe(true);
  expect(isOverflow([...dialog, zero], bound + 1)).toBe(false);
  expect(isOverflow([...dialog, { ...zero, parts: [] }], 1)).toBe(false);
});

it.each([8000, 26176])('固定开销超过 %i 时保留长会话的历史上限和真实增量', (usable) => {
  const fixed = 54000;
  const prefix = [user('a'), step('step', 60, 'read', 'x', 500)];
  const sent = { anchor: null, size: historySize(prefix), ratio: 4 };
  const text = 'A'.repeat(4 * usable);
  expect(projectWindow(prefix, usable, undefined, undefined, sent, fixed).overflow).toBe(false);
  expect(projectWindow([...prefix, user('more', text)], usable, undefined, undefined, sent, fixed).overflow).toBe(true);
  const handoff = { id: 'h', boundaryMessageId: 'step', summaryText: '保留任务目标', createdAt: 3 };
  for (const [tail, expected] of [
    ['继续', false],
    [text, true],
  ] as const) {
    expect(projectWindow([...prefix, user('next', tail)], usable, undefined, handoff, undefined, fixed).overflow).toBe(
      expected,
    );
  }
});

it('切换模型后旧账单不充当当前模型的首次预算', () => {
  const prior = step('a', 1, 'read', 'x', 9000);
  const next = user('b');
  if (next.info.role !== 'user') throw new Error('Expected user');
  next.info.model = { providerID: 'p', modelID: 'other' };
  expect(projectWindow([prior, next], 8000, undefined, undefined, undefined, 2000).overflow).toBe(false);
});

it('预估超窗时仅交接已送达的历史，提供方实际拒绝后可交接超过窗口的最新输入', () => {
  const current = user('current', '归档证据'.repeat(3000));
  const messages = [user('previous'), step('done'), current];
  expect(selectCompactionBoundary(messages, 8000, 'auto')).toBe(1);
  expect(selectCompactionBoundary(messages, 8000, 'auto', true)).toBe(2);
});
