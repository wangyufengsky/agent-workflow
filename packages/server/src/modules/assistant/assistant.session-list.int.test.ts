import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  changeAssistantAutomationOp,
  contactSessionOp,
  createConversationOp,
  grantSessionAccessOp,
  readSessionSourceOp,
  revokeSessionAccessOp,
  SESSION_TIMELINE_LIMIT,
  sendAssistantMessageOp,
  sessionAccessOp,
  sessionRequestsOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

async function measured<T>(list: () => Promise<T>) {
  const select = /^\s*(?:select|with)\b/iu;
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  const get = vi.spyOn(StatementSync.prototype, 'get');
  const all = vi.spyOn(StatementSync.prototype, 'all');
  const run = vi.spyOn(StatementSync.prototype, 'run');
  try {
    const start = performance.now();
    const result = await list();
    const elapsed = performance.now() - start;
    const prepared = prepare.mock.calls.filter(([s]) => select.test(s)).length;
    const executed = [...get.mock.contexts, ...all.mock.contexts, ...run.mock.contexts].filter(
      (s) => s instanceof StatementSync && select.test(s.sourceSQL),
    ).length;
    return { result, prepared, executed, ms: Math.round(elapsed * 1000) / 1000 };
  } finally {
    prepare.mockRestore();
    get.mockRestore();
    all.mockRestore();
    run.mockRestore();
  }
}
it.each(['shared', 'distinct', 'history'] as const)(
  'S4 同页多份授权不逐行查询，派发前重新验权（%s）',
  async (variant) => {
    const t = await createTestApp();
    try {
      const { project } = await addProject(t);
      const create = async (title: string) =>
        (await t.call(createConversationOp, { title, projectId: project.id })).body.id;
      const pause = async (id: string) => t.call(changeAssistantAutomationOp, { id, generation: 0, action: 'pause' });
      const owner = await create('检查范围');
      await pause(owner);
      const shared = await create('共同来源');
      const seqs: number[] = [];
      if (variant === 'history') {
        for (let n = 0; n < 4; n++) {
          t.fake.enqueue(script().text('材料 ' + n));
          expect(
            (
              await t.call(sendAssistantMessageOp, {
                id: shared,
                text: '来源 ' + n,
                context: { page: 'home', params: {} },
              })
            ).status,
          ).toBe(200);
          await t.fake.settled();
        }
        seqs.push(
          ...t.app.services.assistant
            .transcript(shared, 0)
            .entries.filter((e) => e.kind === TranscriptEntryKind.UserMessage)
            .map((e) => e.seq),
        );
        expect(seqs).toHaveLength(4);
      }
      await pause(shared);
      const stats: { page: string; rows: number; prepared: number; executed: number; ms: number }[] = [];
      const grants = new Map<string, { targetId: string; requestId: string; seq?: number }>();
      const before = t.fake.prompts.length;
      for (let n = 1; n <= SESSION_TIMELINE_LIMIT; n++) {
        const targetId = variant === 'distinct' ? await create('来源 ' + n) : shared;
        if (targetId !== shared) await pause(targetId);
        const seq = seqs[n % 4];
        const link = await t.call(grantSessionAccessOp, {
          id: owner,
          targetId,
          projectId: project.id,
          ...(seq && { history: [seq], returnHistory: [seq] }),
        });
        expect(link.status).toBe(201);
        const question = await t.call(contactSessionOp, {
          id: owner,
          grantId: link.body.id,
          clientKey: randomUUID(),
          goal: '核对编号 ' + n,
          expected: '结论',
        });
        expect(question.status).toBe(201);
        grants.set(link.body.id, { targetId, requestId: question.body.id, ...(seq && { seq }) });
        if (![1, 5, 10, SESSION_TIMELINE_LIMIT].includes(n)) continue;
        const { result, ...counts } = await measured(() => t.call(sessionRequestsOp, { id: owner }));
        const { result: access, ...other } = await measured(() => t.call(sessionAccessOp, { id: owner }));
        expect(result.body.items).toHaveLength(n);
        expect(access.body.items).toHaveLength(n);
        for (const item of result.body.items)
          expect(item).toMatchObject({
            id: grants.get(item.grantId)?.requestId,
            available: true,
            targetId: grants.get(item.grantId)?.targetId,
          });
        for (const item of access.body.items)
          expect(item).toMatchObject({
            available: true,
            targetId: grants.get(item.id)?.targetId,
            history: grants.get(item.id)?.seq ? [grants.get(item.id)?.seq] : [],
          });
        stats.push({ page: 'requests', rows: n, ...counts }, { page: 'access', rows: n, ...other });
      }
      if (process.env.AW_SESSION_SQL)
        await appendFile(process.env.AW_SESSION_SQL, JSON.stringify({ variant, stats }) + '\n');
      for (const page of ['requests', 'access']) {
        const rows = stats.filter((x) => x.page === page);
        expect(rows.every((s) => s.prepared > 0 && s.executed > 0)).toBe(true);
        for (const key of ['prepared', 'executed'] as const)
          expect(new Set(rows.map((s) => s[key])).size, JSON.stringify(rows)).toBe(1);
      }
      const [entry] = grants.entries();
      if (!entry) throw new Error('No grant');
      const [grantId, record] = entry;
      expect((await t.call(revokeSessionAccessOp, { id: owner, grantId })).status).toBe(204);
      const page = (await t.call(sessionRequestsOp, { id: owner })).body.items;
      expect(page.filter((x) => !x.available).map((x) => x.grantId)).toEqual([grantId]);
      if (record.seq)
        expect(
          (await t.call(readSessionSourceOp, { id: owner, requestId: record.requestId, seq: record.seq })).status,
        ).toBe(403);
      if (variant === 'distinct') {
        await t.call(changeAssistantAutomationOp, { id: record.targetId, generation: 0, action: 'resume' });
        await t.fake.settled();
        expect(t.fake.prompts).toHaveLength(before);
      }
    } finally {
      await t.close();
    }
  },
);
