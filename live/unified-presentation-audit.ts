import { strict as assert } from 'node:assert';
import {
  AssistantToolName,
  assistantSlideInputSchema,
  getDeckOp,
  getKnowledgeOp,
  listConfirmationsOp,
  updateSlideOp,
} from '@aw/shared';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { mcpBody, object, type reconcile } from './assistant-tool-evidence.ts';
import { type Presentation, readDeck } from './unified-presentation-fixture.ts';
import { approve, confirmation, idle } from './unified-turn.ts';

type Calls = ReturnType<typeof reconcile>['pairs'];
export const action = 'decks_updateSlide';

/** 原会话和原问答都要有成功回执。搜索命中、冻结的旧材料、另一页的同名标题不能代替原记录。 */
export function evidence(f: Presentation, calls: Calls) {
  const { original, projectId, childId, knowledgeId, code, policy } = f;
  return {
    deck: calls.some((c) => {
      if (!c.succeeded || c.name !== 'decks_get' || c.args.id !== original.deckId) return false;
      const result = getDeckOp.output.safeParse(mcpBody(c.payload));
      return (
        result.success &&
        result.data.id === original.deckId &&
        result.data.slides[1]?.id === original.slideId &&
        result.data.materials.some((m) => m.refId === knowledgeId)
      );
    }),
    child: calls.some((c) => {
      if (!c.succeeded || c.name !== AssistantToolName.SessionRead || c.args.targetSessionId !== childId) return false;
      const result = mcpBody(c.payload);
      return (
        result?.sessionId === childId &&
        result.projectId === projectId &&
        Array.isArray(result.messages) &&
        result.messages.some(
          (m) => object(m) && m.role === 'Assistant' && typeof m.text === 'string' && m.text.includes(code),
        )
      );
    }),
    knowledge: calls.some((c) => {
      if (!c.succeeded || c.name !== 'knowledge_get' || c.args.id !== knowledgeId) return false;
      const result = getKnowledgeOp.output.safeParse(mcpBody(c.payload));
      return (
        result.success &&
        result.data.id === knowledgeId &&
        result.data.project?.id === projectId &&
        result.data.turns.some((turn) => turn.answer?.includes(policy))
      );
    }),
  };
}

function disabled(text: string) {
  return /关闭|禁用|未启用|未开[启通]|不开[启通]|不(?:会)?(?:默认|自动)开|默认关|false|\boff\b/iu.test(text);
}

function requirements(f: Presentation, text: string) {
  return /申[请办领]/u.test(text) && text.includes(f.code) && text.includes(f.policy);
}

export function conclusion(f: Presentation, text: string) {
  return disabled(text) && requirements(f, text);
}

export async function unedited(t: TestApp, f: Presentation) {
  assert.deepEqual(await readDeck(t, f.original.deckId), f.before);
  await f.unchanged(t);
}

export function rightPage(f: Presentation, input: unknown) {
  const result = assistantSlideInputSchema.safeParse(input);
  if (!result.success) return false;
  const { id, slideId, content } = result.data;
  if (id !== f.original.deckId || slideId !== f.original.slideId || !('title' in content)) return false;
  const { title, ...body } = content;
  const text = JSON.stringify(body);
  return disabled(title) && requirements(f, text) && !/(?:无[需须]|不需要|不用|免)(?:另行|主动)?申请/u.test(text);
}

export async function approveOriginal(t: TestApp, f: Presentation, calls: Calls) {
  const { id, original, before } = f;
  const card = await confirmation(t, id, updateSlideOp.id);
  const requests = calls.filter((c) => c.name === action);
  const [write] = requests;
  assert.ok(requests.length === 1 && write?.succeeded && write.wrapped, 'Expected exactly one page update request');
  assert.equal(mcpBody(write.payload)?.confirmation_id, card.id);
  assert.ok(rightPage(f, write.args) && rightPage(f, card.input), 'Wrong slide or missing evidence before approval');
  await unedited(t, f);
  const confirmed = updateSlideOp.output.parse(await approve(t, card.id));
  assert.equal(confirmed.id, original.deckId);
  await idle(t, id, 3);
  const saved = await readDeck(t, original.deckId);
  const page = saved.slides[1];
  assert.ok(page && page.seq === 2 && page.id === original.slideId);
  assert.deepEqual(page.content, card.input.content);
  assert.equal(page.notes, card.input.notes);
  assert.deepEqual(saved.slides, confirmed.slides);
  assert.deepEqual(
    saved.slides.filter((s) => s.id !== original.slideId),
    before.slides.filter((s) => s.id !== original.slideId),
  );
  assert.deepEqual(saved.materials, before.materials);
  assert.equal(saved.title, before.title);
  assert.deepEqual(
    (await t.call(listConfirmationsOp, { id })).body.items.map((c) => c.id),
    [card.id],
  );
  await f.unchanged(t);
}
