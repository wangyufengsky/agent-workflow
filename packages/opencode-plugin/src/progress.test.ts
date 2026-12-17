import type { ProgressRecord } from '@aw/shared';
import { type Messages, writeAction } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { actionKey, feedback, progress, recordedWrite } from './progress.ts';
import { nameOf, readWire, workingSet } from './wire.ts';

function next(i: number, tool: string, input: unknown, output: string, prior?: ProgressRecord) {
  const step = {
    info: { id: 'm' + i, role: 'assistant' },
    parts: [{ type: 'tool', tool, state: { status: 'completed', input, output } }],
  };
  return progress([step] as unknown as Messages, 'request', prior);
}

it('K11 跨重启连续查询时钟或目录不能靠变化的输出和调用说明清零', () => {
  let prior: ProgressRecord | undefined;
  const tips: number[] = [];
  for (let i = 1; i <= 9; i++) {
    const command = i % 2 ? 'date +%s' : 'pwd';
    prior = next(
      i,
      'bash',
      { command, description: String(i) },
      i % 2 ? String(1000 + i) : '/demo',
      prior && structuredClone(prior),
    );
    if (feedback(prior)) tips.push(i);
  }
  expect(tips).toEqual([3, 5, 8]);
  expect(prior).toMatchObject({ count: 9, writes: 0 });
});
it('K11 不同文件和页码即使同文也有证据，调换参数顺序不能冒充新分页', () => {
  let prior: ProgressRecord | undefined;
  for (let i = 1; i <= 12; i++) {
    prior = next(i, 'read', { filePath: 'file-' + (i % 2), offset: i }, 'ok', prior);
    expect(prior.count).toBe(0);
  }
  const same = next(13, 'read', { offset: 12, filePath: 'file-0' }, 'ok', prior);
  expect(same.count).toBe(1);
  const wait = next(14, 'agent-workflow-app_wait_for_sessions', {}, '{"waitId":"turn"}', same);
  expect(wait.count).toBe(0);
});
it('K11 变更动作与只读查询分开，保存回执、结束计划和撤回工作都须防重', () => {
  const writes = (name: string, action: string) => writeAction('agent-workflow-app_' + name, { action });
  expect(writes('check_session_task', 'check')).toBe(false);
  expect(writes('check_session_task', 'save')).toBe(true);
  expect(writes('manage_session_schedule', 'list')).toBe(false);
  expect(writes('manage_session_schedule', 'edit')).toBe(true);
  expect(writes('report_schedule_result', 'completed')).toBe(true);
  expect(writes('cancel_session_work', 'stop')).toBe(true);
});
it('K10 同名后缀不享受内置工具豁免，按需加载只选完整名称', () => {
  const extras = Array.from({ length: 40 }, (_, i) => ({
    name: 'other_' + i + '_recall',
    description: 'x'.repeat(5000),
  }));
  const tools = [{ name: 'agent-workflow-app_recall' }, { name: 'read' }, ...extras];
  const wire = readWire(JSON.stringify({ messages: [], tools }));
  const chosen = workingSet(wire, '读取历史', 230000, [], true, { requested: ['other_24_recall'] }).map(nameOf);
  expect(chosen).toContain('agent-workflow-app_recall');
  expect(chosen.filter((name) => name.startsWith('other_'))).toEqual(['other_24_recall']);
});

it('K10 收缩目录后优先保留本轮实际使用的工具，同级常用项不按字母挤掉它', () => {
  const tools = ['bash', 'glob', 'grep', 'read', 'workspace_ledger'].map((name) => ({
    name,
    description: 'x'.repeat(4600),
  }));
  const wire = readWire(JSON.stringify({ messages: [], tools }));
  for (const current of ['read', 'workspace_ledger']) {
    const selected = workingSet(wire, '继续', 230000, [current, 'disabled'], true);
    expect(selected.map(nameOf)).toContain(current);
    expect(selected.map(nameOf)).not.toContain('disabled');
    expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThanOrEqual(18000);
  }
});

it('K10 系统点名的工具在授权目录中优先，不从指令合成未开放的工具', () => {
  const prerequisite = 'agent-workflow-app_suggest_development';
  const absent = 'agent-workflow-app_disabled';
  const prompt = 'Call ' + prerequisite + ' before any inspection. Never use ' + absent + '.';
  const tools = [
    ...Array.from({ length: 45 }, (_, i) => ({ name: 'agent-workflow-app_admin_' + i, description: 'x'.repeat(3090) })),
    { name: prerequisite, description: 'x'.repeat(1600) },
  ];
  for (const body of [
    { messages: [{ role: 'system', content: prompt }] },
    { messages: [{ role: 'developer', content: [{ type: 'text', text: prompt }] }] },
    { messages: [], system: prompt },
    { input: [], instructions: prompt },
    { contents: [], systemInstruction: { parts: [{ text: prompt }] } },
  ]) {
    const wire = readWire(JSON.stringify({ ...body, tools }));
    const chosen = workingSet(wire, '修改标题', 88000, [], false).map(nameOf);
    expect(chosen).toContain(prerequisite);
    expect(chosen).not.toContain(absent);
    expect(chosen.length).toBeLessThan(tools.length);
  }
});

it('K09 仅在相同用户意图内拦截未确认结果，恢复步骤也不重放成功动作', () => {
  const user = { info: { role: 'user', id: 'request' }, parts: [] };
  const input = { command: 'save', workdir: 'demo', description: 'first' };
  const key = actionKey('bash', { workdir: 'demo', description: 'reconcile', command: 'save' });
  const attempt = (status: string, output = '', exit?: number) =>
    [
      user,
      {
        info: { role: 'assistant', id: 'step' },
        parts: [{ type: 'tool', tool: 'bash', state: { status, input, output, error: output, metadata: { exit } } }],
      },
    ] as unknown as Messages;
  for (const history of [
    attempt('error', 'Connection interrupted'),
    attempt('completed', '待核实'),
    attempt('completed', '(no output)', 1),
    attempt('running'),
    attempt('pending'),
  ]) {
    expect(recordedWrite(history, 'request', 'bash', key, false, 0)).toBe(true);
    expect(recordedWrite(history, 'request', 'bash', actionKey('bash', { ...input, command: 'check' }), false, 0)).toBe(
      false,
    );
    const later = [...history, { ...user, info: { ...user.info, id: 'next' } }] as unknown as Messages;
    expect(recordedWrite(later, 'next', 'bash', key, true, 0)).toBe(false);
  }
  const success = attempt('completed', 'saved', 0);
  expect(recordedWrite(attempt('completed', 'sample: interrupted', 0), 'request', 'bash', key, false, 0)).toBe(false);
  expect(recordedWrite(success, 'request', 'bash', key, false, 0)).toBe(false);
  expect(recordedWrite(success, 'request', 'bash', key, true, 2)).toBe(true);
  expect(recordedWrite(success, 'missing', 'bash', key, true, 2)).toBe(true);
});

it('K11 成功读到失败日志仍是证据，工具本身失败时改变诊断文字也不会产生进展', () => {
  let valid: ProgressRecord | undefined;
  let failed: ProgressRecord | undefined;
  for (let i = 1; i <= 10; i++) {
    const record = { status: 'failed', isError: true, failed: true, part: i };
    valid = next(
      i,
      'read',
      { filePath: 'run.jsonl', offset: i },
      '<content>' + JSON.stringify(record) + '</content>',
      valid,
    );
    failed = next(i, 'business_import', {}, JSON.stringify(record), failed);
  }
  expect(valid?.count).toBe(0);
  expect(failed?.count).toBe(10);
  expect(next(1, 'read', { filePath: 'record.json' }, '{"status":"failed"}').count).toBe(0);
  expect(
    next(1, 'agent-workflow-app_inspect_session_request', { action: 'detail' }, '{"messages":[{"status":"failed"}]}')
      .count,
  ).toBe(0);
  expect(
    next(1, 'agent-workflow-app_inspect_session_request', { action: 'detail' }, '{"status":"failed","messages":[]}')
      .count,
  ).toBe(0);
  expect(next(1, 'business_import', {}, '{"status":"completed","records":[{"failed":true}]}').count).toBe(0);
  for (const error of [{ failed: true }, { isError: true }, { status: 'failed' }, { status: 'blocked' }])
    expect(next(1, 'business_import', {}, JSON.stringify(error)).count).toBe(1);
});

it('K09 同一意图下已派发的协作不可重复创建，新问题、新一轮和明确失败后仍可继续', () => {
  const input = { projectId: 'p', question: 'q' };
  for (const name of [
    'knowledge_ask',
    'knowledge_followUp',
    'delegate_work',
    'decks_create',
    'tasks_create',
    'contact_session',
  ]) {
    const tool = 'agent-workflow-app_' + name;
    expect(writeAction(tool, input), name).toBe(true);
    const key = actionKey(tool, { question: 'q', projectId: 'p' });
    const prior = (status: string, output = '{"status":"researching"}') =>
      [
        { info: { id: 'intent', role: 'user' }, parts: [] },
        {
          info: { id: 'created', role: 'assistant' },
          parts: [{ type: 'tool', tool, state: { input, status, output, error: 'Rejected' } }],
        },
      ] as unknown as Messages;
    const history = prior('completed');
    expect(recordedWrite(history, 'intent', tool, key, false, history.length), name).toBe(true);
    expect(recordedWrite(history, 'intent', tool, actionKey(tool, { ...input, question: 'next' }), false, 0)).toBe(
      false,
    );
    expect(recordedWrite(prior('error'), 'intent', tool, key, false, 0)).toBe(false);
    expect(recordedWrite(prior('completed', '{"isError":true}'), 'intent', tool, key, false, 0)).toBe(false);
    const next = [...history, { info: { id: 'next', role: 'user' }, parts: [] }] as unknown as Messages;
    expect(recordedWrite(next, 'next', tool, key, false, history.length)).toBe(false);
  }
  expect(writeAction('other_knowledge_ask', input)).toBe(false);
});

it.each(['catalog_inventory', 'workspace_list_files', 'office_list_directory', 'agent-workflow-app_get_app_status'])(
  'K11 %s 仅观察时间变化不能抵消空转，换页、换对象和新记录可以继续',
  (tool) => {
    let prior: ProgressRecord | undefined;
    const tips: number[] = [];
    const sample = (i: number, path: string, page: number, files: unknown[] = [], status = 'ready') => {
      const evidence = { status, files, checkedAt: i, traceId: 'trace-' + i, request_id: i };
      prior = next(
        i,
        tool,
        { path, page, description: 'sample' + i },
        JSON.stringify(evidence),
        prior && structuredClone(prior),
      );
      if (feedback(prior)) tips.push(prior.count);
      return prior.count;
    };
    for (let i = 1; i <= 10; i++) expect(sample(i, 'src', 1)).toBe(i - 1);
    expect(tips).toEqual([3, 5, 8]);
    expect(sample(11, 'src', 2)).toBe(0);
    expect(sample(12, 'src', 1)).toBe(1);
    expect(sample(13, 'lib', 1)).toBe(0);
    expect(sample(14, 'lib', 1, [{ id: 1, checkedAt: 1 }])).toBe(0);
    expect(sample(15, 'lib', 1, [{ id: 1, checkedAt: 2 }])).toBe(0);
    expect(sample(16, 'lib', 1, [{ id: 1, checkedAt: 2 }], 'archived')).toBe(0);
    expect(sample(17, 'lib', 1, [{ id: 1, checkedAt: 2 }], 'archived')).toBe(1);
  },
);
it('K11 不改写文件正文和未知工具的业务数据，追踪字段剔除只用于已知清单与状态查询', () => {
  for (const tool of ['read', 'order_lookup', 'ingest']) {
    const a = next(1, tool, {}, '{"checkedAt":1}');
    expect(next(2, tool, {}, '{"checkedAt":2}', a).count).toBe(0);
  }
  const a = next(1, 'catalog_inventory', {}, 'changed at: 1');
  expect(next(2, 'catalog_inventory', {}, 'changed at: 2', a).count).toBe(0);
});
