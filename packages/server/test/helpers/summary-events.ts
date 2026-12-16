import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ServerEventType } from '@aw/shared';
import type { TestApp } from './app.ts';
import { waitForEvent } from './events.ts';

// 预算上报在前台发送前完成。等最后一份后台意图提交终态，不依赖模型速度或定时轮询。
export async function settleSummary(t: TestApp, id: string, timeoutMs = 20000) {
  const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  try {
    const last = db.prepare(
      "SELECT json_extract(event,'$.status') AS status FROM context_summary_events WHERE conversation_id=? ORDER BY id DESC LIMIT 1",
    );
    const settled = () => {
      const status = last.get(id)?.status;
      return status !== 'queued' && status !== 'generating' && status !== 'generated';
    };
    if (!settled())
      await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && settled(), timeoutMs);
  } finally {
    db.close();
  }
}
