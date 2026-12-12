import { test as base, expect, type Response } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';

/** 自动登记本页创建的聊天。通过 request 或工具创建的对话由用例按实际返回的 ID 登记。 */
export const test = base.extend<{ ownConversation: (id: string) => void }>({
  ownConversation: [
    async ({ page, request }, use) => {
      const owned = new Set<string>();
      const captured: Promise<void>[] = [];
      const capture = (response: Response) => {
        if (
          response.request().method() !== 'POST' ||
          !/\/assistant\/(?:conversations(?:\/[^/]+\/(?:continuations|edits\/fork))?|source-handoff)$/.test(
            new URL(response.url()).pathname,
          ) ||
          !response.ok()
        )
          return;
        captured.push(
          response.json().then((conversation: { id: string }) => {
            owned.add(conversation.id);
          }),
        );
      };
      page.on('response', capture);
      try {
        await use((id) => {
          owned.add(id);
        });
      } finally {
        page.off('response', capture);
        await Promise.all(captured);
        // 后创建的子会话先关闭，保留原父子关系直至子会话回收。
        for (const id of [...owned].reverse()) {
          const response = await request.get(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
          if (response.status() === 404) continue;
          expect(response.ok()).toBe(true);
          const conversation: { busy: boolean } = await response.json();
          if (conversation.busy) {
            const stopped = await request.post(`${API_BASE}/assistant/conversations/${id}/abort`, {
              headers: AUTH,
              data: {},
            });
            expect(stopped.ok()).toBe(true);
          }
          const removed = await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
          expect(removed.ok()).toBe(true);
        }
      }
    },
    { auto: true },
  ],
});
