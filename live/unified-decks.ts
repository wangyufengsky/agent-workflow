import { strict as assert } from 'node:assert';
import {
  AttemptKind,
  createDeckOp,
  DeckStatus,
  generateDeckOp,
  getDeckOp,
  ServerEventType,
  SlideLayout,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';

/** 仅准备两份同名的历史文稿。写入、确认及新一轮查询使用重新启动的真实应用。 */
export async function seedDecks(t: TestApp) {
  const title = '退款上线说明';
  const slides = [
    { layout: SlideLayout.Cover, title, points: ['本周进展'] },
    { layout: SlideLayout.Bullets, title: '待核对', points: ['查看开关'] },
    { layout: SlideLayout.Ending, title: '下一步', points: ['检查指标'] },
  ];
  const end = (kind: AttemptKind) =>
    waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === kind && attempt.endedAt !== null,
    );
  const writer = { agent: 'aw-slides' };
  for (const subtitle of ['第一份', '第二份']) {
    t.fake.enqueue(
      script().callTool('submit_outline', {
        title,
        understanding: { audience: '研发组', duration: '5 分钟', assumptions: ['熟悉系统'] },
        slides,
      }),
      writer,
    );
    const outlined = end(AttemptKind.DeckOutline);
    const created = await t.call(createDeckOp, {
      brief: title,
      materials: [{ kind: 'text', content: '退款开关待核实。' }],
    });
    assert.equal(created.status, 201);
    const id = created.body.id;
    await outlined;
    await t.fake.settled();
    t.fake.enqueue(
      script()
        .callTool('submit_slide', { page: 1, content: { layout: SlideLayout.Cover, title, subtitle } })
        .callTool('submit_slide', {
          page: 2,
          content: { layout: SlideLayout.Bullets, title: '待核对', bullets: ['查看开关'] },
        })
        .callTool('submit_slide', {
          page: 3,
          content: { layout: SlideLayout.Ending, title: '下一步', subtitle: '检查指标' },
        }),
      writer,
    );
    const made = end(AttemptKind.DeckSlides);
    assert.equal((await t.call(generateDeckOp, { id })).status, 200);
    await made;
    await t.fake.settled();
    assert.equal((await t.call(getDeckOp, { id })).body.status, DeckStatus.Ready);
  }
}
