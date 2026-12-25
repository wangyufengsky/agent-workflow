import { WorkbenchTodoStatus, workbenchDayResponseSchema, workbenchTodoSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

test('会话栏只取今日待办，状态更新同步计数，进入工作台后再加载完整活动', async ({ page, request }) => {
  await createProject(request, null);
  const today = '2031-05-12';
  await page.clock.setFixedTime(new Date(2031, 4, 12, 12));
  const base = `${API_BASE}/workbench`;
  const created: string[] = [];
  const requests: URL[] = [];
  page.on('request', (req) => {
    if (req.method() === 'GET' && req.url().startsWith(base)) requests.push(new URL(req.url()));
  });
  async function save(data: { id?: string; date?: string; title?: string; status: WorkbenchTodoStatus }) {
    const res = await request.post(`${base}/todos/upsert`, { headers: AUTH, data });
    expect(res.ok()).toBe(true);
    const todo = workbenchTodoSchema.parse(await res.json());
    if (!data.id) created.push(todo.id);
    return todo;
  }
  try {
    const todo = await save({ date: today, title: '核对当日明细', status: WorkbenchTodoStatus.Todo });
    const doing = await save({ date: today, title: '复查回执', status: WorkbenchTodoStatus.Doing });
    const later = await save({ date: today, title: '整理备注', status: WorkbenchTodoStatus.Snoozed });
    await save({ date: today, title: '已确认范围', status: WorkbenchTodoStatus.Done });
    const yesterday = await save({ date: '2031-05-11', title: '昨日未完', status: WorkbenchTodoStatus.Todo });
    await page.goto('/');
    const link = page.getByRole('link', { name: /^今日工作台/ });
    await expect(link).toHaveText(/今日工作台\s*3$/);
    await save({ id: doing.id, status: WorkbenchTodoStatus.Done });
    await expect(link).toHaveText(/今日工作台\s*2$/);
    expect(requests.filter((u) => u.pathname.endsWith('/day') || u.pathname.endsWith('/activity'))).toHaveLength(0);
    const dates = requests.filter((u) => u.pathname.endsWith('/todos')).map((u) => u.searchParams.get('date'));
    expect(new Set(dates)).toEqual(new Set([today]));
    const opened = page.waitForResponse((r) => r.url().startsWith(`${base}/day?`) && r.request().method() === 'GET');
    await link.click();
    const response = await opened;
    expect(response.status()).toBe(200);
    const day = workbenchDayResponseSchema.parse(await response.json());
    expect(day.date).toBe(today);
    expect(day.yesterdayUnfinished.map((t) => t.id)).toContain(yesterday.id);
    expect(day.activity.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: `todo:${doing.id}`, title: doing.title })]),
    );
    await expect(page.getByText(todo.title, { exact: true })).toBeVisible();
    await save({ id: later.id, status: WorkbenchTodoStatus.Done });
    await save({ id: todo.id, status: WorkbenchTodoStatus.Done });
    await expect(link).toHaveText('今日工作台');
    await save({ id: todo.id, status: WorkbenchTodoStatus.Todo });
    await expect(link).toHaveText(/今日工作台\s*1$/);
  } finally {
    for (const id of created) await request.delete(`${base}/todos/${id}`, { headers: AUTH });
  }
});
