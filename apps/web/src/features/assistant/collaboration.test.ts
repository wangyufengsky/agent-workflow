import { type CollaborationDTO, TaskStatus } from '@aw/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { queryKeys } from '../../api/query-keys.ts';
import { collaborationsQuery, refreshCollaborations } from './collaboration.queries.ts';
import { groupOf, progressOf, requests } from './collaboration-status.ts';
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
  expect(groupOf({ ...task, status: 'failed', problem: '未能读取文件' })).toBe('stopped');
  expect(groupOf({ ...task, status: 'completed' })).toBe('completed');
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

it('没有任务 ID 的待处理事件根据尝试刷新问答或 PPT 及其来源，其他会话保持不变', async () => {
  const client = new QueryClient();
  const owner = collaborationsQuery('one').queryKey;
  const other = collaborationsQuery('two').queryKey;
  const question = queryKeys.knowledgeConversation('qa');
  const deck = queryKeys.deck('slides');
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
  client.clear();
});
