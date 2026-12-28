import { type CollaborationDTO, type DelegationChanges, ErrorCode, TaskStatus } from '@aw/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { queryKeys } from '../../api/query-keys.ts';
import {
  allCollaborationsQuery,
  collaborationSearchQuery,
  collaborationsQuery,
  delegationChangesQuery,
  refreshCollaborations,
  refreshDelegationWorktree,
} from './collaboration.queries.ts';
import { groupOf, problemOf, progressOf, requests, stateOf, workFor } from './collaboration-status.ts';
import { tabKey } from './workspace-state.ts';

const task = {
  id: 'task',
  kind: 'task',
  key: 'AW-1',
  title: '查看登录流程',
  status: TaskStatus.Running,
  stage: '读取项目',
  conversationId: 'one',
  projectId: 'project',
  seq: 1,
  total: 0,
  done: 0,
  problem: null,
  updatedAt: 1,
  inboxIds: [],
  questions: [],
} satisfies CollaborationDTO;

it('按真实阶段显示任务，生成计划前不展示虚构完成数，两个请求让一项工作进入待处理', () => {
  expect(groupOf(task)).toBe('active');
  expect(progressOf(task)).toBe('执行中 · 读取项目');
  const blocked = { ...task, inboxIds: ['first', 'second'], total: 3, done: 1 };
  expect(requests(blocked)).toBe(2);
  expect(groupOf(blocked)).toBe('waiting');
  expect(progressOf(blocked)).toContain('已完成 1 / 3 步');
  const failed = { ...task, status: TaskStatus.Failed, problem: ErrorCode.AttemptSessionError };
  expect(groupOf(failed)).toBe('ended');
  expect(stateOf(failed)).toBe('failed');
  expect(problemOf(failed)).toMatch(/模型服务返回了错误.*任务详情.*重试/);
  expect(groupOf({ ...task, status: 'completed' })).toBe('ended');
  expect(stateOf({ ...task, status: 'completed' })).toBe('completed');
  expect(stateOf({ ...task, status: 'cancelled' })).toBe('stopped');
});

it('仅显示本会话的工作，按类型和 ID 去重，最新状态优先', () => {
  const newer = { ...task, updatedAt: 3, status: TaskStatus.Completed };
  const deck = {
    ...task,
    kind: 'deck',
    status: 'outline_ready',
    attemptId: 'first',
    slides: 2,
    updatedAt: 2,
  } satisfies CollaborationDTO;
  const items = workFor('one', [deck, task, newer, task, { ...task, id: 'other', conversationId: 'two' }]);
  expect(items).toEqual([newer, deck]);
  expect(items.map((item) => groupOf(item))).toEqual(['ended', 'waiting']);
  expect(stateOf({ ...deck, status: 'ready', problem: ErrorCode.AttemptSessionError })).toBe('failed');
});

it('追问中的委派显示等待答复，不能与运行或已完成后的独立消息混淆', () => {
  const pending = {
    ...task,
    kind: 'delegation',
    childId: 'child',
    removed: false,
    queuePosition: null,
    status: 'running',
  } satisfies CollaborationDTO;
  const child = { pendingConfirmationIds: [], pendingPermissions: [], delegationWaiting: true };
  expect(groupOf(pending, child)).toBe('waiting');
  expect(progressOf(pending, child)).toBe('等待答复');
  expect(requests(pending, child)).toBe(0);
  expect(groupOf(pending, { ...child, delegationWaiting: false })).toBe('active');
  expect(groupOf({ ...pending, status: 'completed' }, child)).toBe('ended');
});

it('按对象和真实尝试定位，更新同一任务的问题不会新开标签', () => {
  const first = tabKey({ kind: 'task', id: 'same', inboxId: 'q1' });
  expect(first).toBe(tabKey({ kind: 'task', id: 'same', inboxId: 'q2' }));
  expect(first).not.toBe(tabKey({ kind: 'deck', id: 'same' }));
  expect(tabKey({ kind: 'test', taskId: 'a', id: 'attempt' })).not.toBe(
    tabKey({ kind: 'test', taskId: 'b', id: 'attempt' }),
  );
  expect(tabKey({ kind: 'test', taskId: 'a', id: 'attempt' })).not.toBe(
    tabKey({ kind: 'test', taskId: 'a', id: 'later' }),
  );
});

it('一次性专员的进度只更新所属会话，其他会话和全局列表不补读', async () => {
  const client = new QueryClient();
  const owner = collaborationsQuery('one').queryKey;
  client.setQueryData(owner, { items: [{ ...task, kind: 'specialist', id: 'review' }] });
  const untouched = [
    collaborationsQuery('two').queryKey,
    allCollaborationsQuery.queryKey,
    collaborationSearchQuery('Git').queryKey,
  ];
  for (const key of untouched) client.setQueryData(key, { items: [{ ...task, id: 'review', conversationId: 'two' }] });
  await refreshCollaborations(client, 'specialist', 'review');
  expect(client.getQueryState(owner)?.isInvalidated).toBe(true);
  for (const key of untouched) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  client.clear();
});

it('审查报告和审查专员合并后，报告进度同时更新工作树、原会话和搜索结果', async () => {
  const client = new QueryClient();
  const owner = collaborationsQuery('one').queryKey;
  const other = collaborationsQuery('other').queryKey;
  const shared = [owner, allCollaborationsQuery.queryKey, collaborationSearchQuery('Git').queryKey];
  for (const key of shared)
    client.setQueryData(key, {
      items: [{ ...task, kind: 'git_review', id: 'review', attemptId: 'review-run', permissionMode: 'ask' }],
    });
  client.setQueryData(other, {
    items: [{ ...task, kind: 'git_review', id: 'different', attemptId: 'different-run', permissionMode: 'ask' }],
  });
  await refreshCollaborations(client, 'git_review', 'review');
  for (const key of shared) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  client.clear();
});

it('迟到的旧摘要无法覆写事件结果，其他会话相同 ID 的 PPT 不受任务事件影响', async () => {
  const client = new QueryClient();
  const first = collaborationsQuery('one').queryKey;
  const other = collaborationsQuery('two').queryKey;
  const ready: { items: CollaborationDTO[] } = { items: [{ ...task, status: 'completed' }] };
  client.setQueryData(other, {
    items: [{ ...task, kind: 'deck', conversationId: 'two', status: 'ready', attemptId: 'outline', slides: 3 }],
  });
  let finish = (_: { items: CollaborationDTO[] }) => {};
  let reads = 0;
  const query = new QueryObserver(client, {
    queryKey: first,
    queryFn: () =>
      ++reads === 1
        ? new Promise<{ items: CollaborationDTO[] }>((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(ready),
  });
  const unsubscribe = query.subscribe(() => {});
  const refresh = refreshCollaborations(client, 'task', task.id);
  finish({ items: [task] });
  await refresh;
  expect(client.getQueryData(first)).toEqual(ready);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  unsubscribe();
  client.clear();
});

it('新任务还在补入已有摘要时先收到执行事件，按补读后的真实归属更新，其他会话不重读', async () => {
  const client = new QueryClient();
  const reads: string[] = [];
  function mounted(id: string) {
    const queryKey = collaborationsQuery(id).queryKey;
    const pending = Promise.withResolvers<{ items: CollaborationDTO[] }>();
    client.setQueryData(queryKey, { items: [] });
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: async () => {
        reads.push(id);
        return reads.filter((x) => x === id).length === 1 ? pending.promise : { items: [task] };
      },
    });
    return { queryKey, pending, unsubscribe: observer.subscribe(() => {}) };
  }
  const owner = mounted('one');
  const other = mounted('two');
  try {
    expect(reads).toEqual(['one', 'two']);
    // 收到实体引用后重读的摘要尚未返回，事件发生时两段会话里都还没有新任务。
    const running = Promise.all(Array.from({ length: 6 }, () => refreshCollaborations(client, 'task', task.id)));
    other.pending.resolve({ items: [] });
    owner.pending.resolve({ items: [{ ...task, status: TaskStatus.Preparing, stage: null }] });
    await running;
    expect(client.getQueryData(owner.queryKey)).toEqual({ items: [task] });
    expect(client.getQueryData(other.queryKey)).toEqual({ items: [] });
    expect(reads).toEqual(['one', 'two', 'one']);
  } finally {
    owner.unsubscribe();
    other.unsubscribe();
    client.clear();
  }
});

it('补入新任务后再次收到完成事件，迟到的执行中状态不覆盖终态', async () => {
  const client = new QueryClient();
  const queryKey = collaborationsQuery('one').queryKey;
  const preparing = Promise.withResolvers<{ items: CollaborationDTO[] }>();
  const running = Promise.withResolvers<{ items: CollaborationDTO[] }>();
  const reading = Promise.withResolvers<void>();
  const completed = { items: [{ ...task, status: TaskStatus.Completed, stage: null }] };
  client.setQueryData(queryKey, { items: [] });
  let reads = 0;
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      reads++;
      if (reads === 1) return preparing.promise;
      if (reads === 2) {
        reading.resolve();
        return running.promise;
      }
      return completed;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const first = refreshCollaborations(client, 'task', task.id);
    preparing.resolve({ items: [{ ...task, status: TaskStatus.Preparing, stage: null }] });
    await reading.promise;
    await refreshCollaborations(client, 'task', task.id);
    running.resolve({ items: [task] });
    await first;
    expect(client.getQueryData(queryKey)).toEqual(completed);
    expect(reads).toBe(3);
  } finally {
    unsubscribe();
    client.clear();
  }
});

it('等待归属期间的读取错误由原摘要展示，不额外请求', async () => {
  const client = new QueryClient();
  const queryKey = collaborationsQuery('one').queryKey;
  const pending = Promise.withResolvers<{ items: CollaborationDTO[] }>();
  client.setQueryData(queryKey, { items: [] });
  let reads = 0;
  const observer = new QueryObserver(client, {
    queryKey,
    retry: false,
    queryFn: () => {
      reads++;
      return pending.promise;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const update = refreshCollaborations(client, 'task', task.id);
    const error = new Error('Cannot read summary');
    pending.reject(error);
    await update;
    expect(observer.getCurrentResult().error).toBe(error);
    expect(reads).toBe(1);
  } finally {
    unsubscribe();
    client.clear();
  }
});

it('没有任务 ID 的待处理事件根据尝试刷新问答、PPT 或设计及其来源，其他会话保持不变', async () => {
  const client = new QueryClient();
  const owner = collaborationsQuery('one').queryKey;
  const other = collaborationsQuery('two').queryKey;
  const question = queryKeys.knowledgeConversation('qa');
  const deck = queryKeys.deck('slides');
  const design = queryKeys.design('spec');
  const designOwner = collaborationsQuery('three').queryKey;
  client.setQueryData(designOwner, {
    items: [
      { ...task, kind: 'design', id: 'spec', conversationId: 'three', status: 'generating', attemptId: 'chapter' },
    ],
  });
  client.setQueryData(design, { id: 'spec' });
  client.setQueryData(owner, {
    items: [{ ...task, kind: 'knowledge_conversation', id: 'qa', status: 'researching', attemptId: 'inquiry' }],
  });
  client.setQueryData(other, {
    items: [
      {
        ...task,
        kind: 'deck',
        id: 'slides',
        conversationId: 'two',
        status: 'outlining',
        attemptId: 'outline',
        slides: 0,
      },
    ],
  });
  client.setQueryData(question, { id: 'qa' });
  client.setQueryData(deck, { id: 'slides' });
  await refreshCollaborations(client, 'attempt', 'inquiry');
  expect(client.getQueryState(owner)?.isInvalidated).toBe(true);
  expect(client.getQueryState(question)?.isInvalidated).toBe(true);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  expect(client.getQueryState(deck)?.isInvalidated).toBe(false);
  await refreshCollaborations(client, 'attempt', 'outline');
  expect(client.getQueryState(other)?.isInvalidated).toBe(true);
  expect(client.getQueryState(deck)?.isInvalidated).toBe(true);
  expect(client.getQueryState(designOwner)?.isInvalidated).toBe(false);
  expect(client.getQueryState(design)?.isInvalidated).toBe(false);
  await refreshCollaborations(client, 'attempt', 'chapter');
  expect(client.getQueryState(designOwner)?.isInvalidated).toBe(true);
  expect(client.getQueryState(design)?.isInvalidated).toBe(true);
  client.clear();
});

it('合回通知、父子会话事件共用预览，在途旧预览结束后仍补读真实目标', async () => {
  const client = new QueryClient();
  const parentId = 'one';
  const childId = 'child';
  const delegation = {
    ...task,
    kind: 'delegation',
    childId,
    removed: false,
    queuePosition: null,
    status: 'completed',
  } satisfies CollaborationDTO;
  client.setQueryData(collaborationsQuery(parentId).queryKey, { items: [delegation] });
  const queryKey = delegationChangesQuery(parentId, delegation.id).queryKey;
  const before = Promise.withResolvers<DelegationChanges>();
  const started = Promise.withResolvers<void>();
  let previews = 0;
  const initial: DelegationChanges = {
    files: [],
    branch: 'child',
    commit: 'head',
    baseSha: 'base',
    revision: 'preview',
    blocked: null,
    target: null,
  };
  const applied: DelegationChanges = { ...initial, revision: null, blocked: 'present' };
  client.setQueryData(queryKey, initial);
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      previews++;
      if (previews === 1) {
        started.resolve();
        return before.promise;
      }
      return applied;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    await started.promise;
    const changed = Promise.all([
      refreshCollaborations(client, 'conversation', parentId),
      refreshCollaborations(client, 'conversation', childId),
      refreshDelegationWorktree(client, parentId, childId, true),
    ]);
    before.resolve(initial);
    await changed;
    expect(client.getQueryData(queryKey)).toEqual(applied);
    expect(previews).toBe(2);
  } finally {
    unsubscribe();
    client.clear();
  }
});
