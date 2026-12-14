import { API_PREFIX, environmentSchema, OPENCODE_VERSION, RuntimeStatus, ServerEventType } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

test('启动中的空目录不报模型失效，就绪后才检查所选模型', async ({ page, request }) => {
  await createProject(request, null);
  const settings = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
  const env = environmentSchema.parse(
    await (await request.get(API_BASE + '/system/environment', { headers: AUTH })).json(),
  );
  const key = 'opencode/fake-model';
  const binary = { path: 'opencode', version: OPENCODE_VERSION };
  const ready: typeof env = {
    ...env,
    opencode: {
      ...binary,
      status: RuntimeStatus.Ready,
      url: 'http://127.0.0.1',
      startedAt: Date.now(),
      offline: false,
    },
  };
  let state: typeof env = {
    ...env,
    ready: false,
    opencode: { ...binary, status: RuntimeStatus.Starting },
    models: { available: [] },
  };
  const started = Promise.withResolvers<void>();
  try {
    await page.route(
      (url) => url.pathname === API_PREFIX + '/events',
      async (route) => {
        await started.promise;
        await route.fulfill({
          contentType: 'text/event-stream',
          body: `event: ${ServerEventType.RuntimeUpdated}\ndata: ${JSON.stringify(ready.opencode)}\n\n`,
        });
      },
      { times: 1 },
    );
    await patchSettings(request, { 'ai.defaultModel': key });
    await page.route(
      (url) => url.pathname === API_PREFIX + '/system/environment',
      (route) => route.fulfill({ json: state }),
    );
    await page.goto('/?assistant=true');
    const model = page.getByRole('combobox', { name: '对话模型' });
    const message = page.getByText(/所选模型或思考强度已不可用/);
    await expect(model).toContainText(key);
    await expect(model.locator('option')).toHaveCount(1);
    expect(await message.count()).toBe(0);
    state = { ...ready, models: { available: env.models.available.filter((m) => m.modelId !== 'fake-model') } };
    started.resolve();
    await expect(message).toBeVisible();
    state = ready;
    await page.reload();
    await expect(model).toContainText('Fake Model');
    await expect(message).toHaveCount(0);
  } finally {
    started.resolve();
    await patchSettings(request, { 'ai.defaultModel': settings['ai.defaultModel'] });
  }
});
