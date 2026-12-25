// T14 单独执行。pnpm build:plugin && node --test --test-concurrency=1 live/unified-presentation.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AssistantPage, listConfirmationsOp } from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { measure } from './unified-observation.ts';
import { action, approveOriginal, conclusion, evidence, unedited } from './unified-presentation-audit.ts';
import { type Presentation, seedPresentation } from './unified-presentation-fixture.ts';
import { audit } from './unified-recovery-audit.ts';

test('T14 从文稿第 2 页追溯子会话和问答，切到同名文稿后只改刚才核对的原页', async () => {
  let fixture: Presentation | undefined;
  await measure(
    'presentation',
    action,
    async (probe) => {
      assert.ok(fixture);
      const { id, original, other } = fixture;
      const { t, start, facts, verifiedReply } = probe;
      await unedited(t, fixture);
      assert.equal(t.app.services.assistant.get(id).usage.turns, 0);
      start(id);
      const question = await verifiedReply(
        id,
        '这页关于退款的说法准确吗？请查一下关联子会话最新的代码核验答复和这份文稿引用的原问答最新回复，告诉我核实后的默认状态和开通条件，附上两处完整的核验编号。先只核对，不要改动。',
        { page: AssistantPage.PptDeck, params: original },
      );
      const first = await audit(probe, id, '');
      const reply = visibleAssistantMessages(question.entries).at(-1);
      const sources = evidence(fixture, first);
      facts.sources = sources;
      facts.firstTurnLateEntries = question.lateEntries;
      facts.verifiedAnswer = reply?.role === 'Assistant' && conclusion(fixture, reply.text);
      assert.deepEqual(sources, { deck: true, child: true, knowledge: true });
      assert.equal(facts.verifiedAnswer, true);
      assert.deepEqual((await t.call(listConfirmationsOp, { id })).body.items, []);
      await unedited(t, fixture);
      facts.readOnly = true;

      const requested = await verifiedReply(
        id,
        '我已经切到另一份同名文稿了。按刚才的结论改刚才核对的那一页，标题写明正确的默认状态，正文补上开通条件和两个核验编号。只改原来那一页，先给我确认。',
        { page: AssistantPage.PptDeck, params: other },
      );
      facts.secondTurnLateEntries = requested.lateEntries;
      await approveOriginal(t, fixture, await audit(probe, id, action));
      await probe.settled();
      await audit(probe, id, action);
      assert.equal(t.app.services.assistant.get(id).usage.turns, 3);
      facts.changedPages = 1;
      facts.preservedOtherDeckAndTask = true;
    },
    async (t) => {
      fixture = await seedPresentation(t);
    },
  );
});
