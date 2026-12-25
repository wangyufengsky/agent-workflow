// 无真实模型。node --test --test-concurrency=1 live/unified-presentation-fixture.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AssistantPage, AssistantToolName, SlideLayout } from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { reconcile } from './assistant-tool-evidence.ts';
import { action, approveOriginal, conclusion, evidence, rightPage, unedited } from './unified-presentation-audit.ts';
import { readDeck, seedPresentation } from './unified-presentation-fixture.ts';
import { ask } from './unified-turn.ts';
import { scoreRequests, transcript } from './unified-usage.ts';

test('T14 重启预置材料后从原第 2 页读取两份核验记录，两个编号均须另查', async () => {
  const temp = redirectTmpdir('aw-ppt-journey-');
  try {
    let t = await createTestApp();
    try {
      const fixture = await seedPresentation(t);
      const { id, original, other, childId, knowledgeId, code, policy } = fixture;
      const { dataDir } = t;
      await t.close();
      t = await createTestApp({ dataDir });
      await unedited(t, fixture);
      assert.equal(t.fake.prompts.length, 0);
      t.fake.enqueue(
        script()
          .callDeferredTool('decks_get', { id: original.deckId })
          .callAppTool(AssistantToolName.SessionRead, { targetSessionId: childId })
          .callDeferredTool('knowledge_get', { id: knowledgeId }),
      );
      await ask(t, id, '从两份原始记录核对这页。', [], { page: AssistantPage.PptDeck, params: original });
      const prompt = t.fake.prompts[0];
      assert.ok(prompt?.system?.includes(original.slideId));
      assert.ok(!JSON.stringify(prompt).includes(code) && !JSON.stringify(prompt).includes(policy));
      const { sessionId, directory } = t.app.services.assistant.contextSource(id);
      async function calls() {
        assert.ok(sessionId);
        const native = await t.app.services.opencode.sessionMessages({ sessionId, directory });
        const tools = native.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
        const { pairs, complete } = reconcile(tools, transcript(t, id));
        assert.ok(complete && pairs.every((p) => p.succeeded));
        return pairs;
      }
      const first = await calls();
      assert.deepEqual(evidence(fixture, first), { deck: true, child: true, knowledge: true });
      assert.equal(evidence(fixture, first.slice(0, 2)).knowledge, false);
      assert.equal(evidence({ ...fixture, childId: id }, first).child, false);
      assert.equal(evidence({ ...fixture, knowledgeId: id }, first).knowledge, false);
      assert.equal(evidence({ ...fixture, original: other }, first).deck, false);
      await unedited(t, fixture);

      const content = {
        layout: SlideLayout.Bullets,
        title: '开关默认关闭',
        bullets: [`代码 ${code}`, `商户申请 ${policy}`],
      };
      const edit = { id: original.deckId, slideId: original.slideId, content, notes: '已核实' };
      assert.ok(conclusion(fixture, `默认禁用（${code}），需商户申请（${policy}）。`));
      assert.ok(!conclusion(fixture, `默认禁用（${code}），需商户申请。`));
      assert.ok(!rightPage(fixture, { ...edit, id: other.deckId, slideId: other.slideId }));
      assert.ok(!rightPage(fixture, { ...edit, slideId: fixture.before.slides[2]?.id }));
      assert.ok(!rightPage(fixture, { ...edit, content: { ...content, title: '默认开启' } }));
      assert.ok(!rightPage(fixture, { ...edit, content: { ...content, bullets: [`无需申请 ${code} ${policy}`] } }));
      assert.ok(
        !rightPage(fixture, { ...edit, content: { ...content, bullets: [`商户申请 ${code}`] }, notes: policy }),
      );
      t.fake.enqueue(script().callDeferredTool(action, edit));
      await ask(t, id, '按刚才的结论改原页。', [], { page: AssistantPage.PptDeck, params: other });
      assert.ok(t.fake.prompts.at(-1)?.system?.includes(other.slideId));
      const second = await calls();
      const counts = (pairs: typeof second) =>
        scoreRequests('presentation', action, [
          { role: 'main', attempts: pairs.map((p) => p.summary), projected: true },
        ]).counts;
      assert.equal(counts(first), false);
      assert.equal(counts(second), true);
      assert.equal(counts([...second, ...second]), false);
      t.fake.enqueue(script().text('已修改原页。'));
      await approveOriginal(t, fixture, second);
      assert.deepEqual((await readDeck(t, original.deckId)).slides[1]?.content, content);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});
