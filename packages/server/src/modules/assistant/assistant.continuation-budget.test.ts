import { ASSISTANT_CONTINUATION_MAX_CHARS } from '@aw/shared';
import { expect, it } from 'vitest';
import { continuationBudget, fitContinuation } from './assistant.continuation-budget.ts';
import { CONTINUATION_RECENT_HEADING } from './assistant.continuation-context.ts';

const model = { providerId: 'fixture', modelId: 'small', name: 'small', contextLimit: 12000, inputBudget: 6800 };
const client = { listModels: async () => ({ available: [model], defaultModel: 'fixture/small' }) };

const fixed = (tools: number) => ({ tools, protocol: 0, media: 0 });

it('续接按当前模型输入上限扣本轮可见工具一次，并保留原回复预留', async () => {
  const system = 's'.repeat(600);
  const text = 't'.repeat(200);
  const allotment = await continuationBudget(client, '/project', null, system, text, fixed(500));
  expect(allotment).toBe(5500);
  expect(
    await continuationBudget(client, '/project', null, system, text, { tools: 500, protocol: 300, media: 2048 }),
  ).toBe(5500 - 300 - 2048);
  const noLookup = {
    listModels: async () => {
      throw new Error('Catalog already resolved');
    },
  };
  expect(await continuationBudget(noLookup, '/project', null, system, text, fixed(500), model)).toBe(allotment);
  expect(await continuationBudget(noLookup, '/project', null, system, text, fixed(54000), null)).toBe(
    ASSISTANT_CONTINUATION_MAX_CHARS,
  );
  expect(await continuationBudget(client, '/project', null, system, text, fixed(7000))).toBe(0);
  expect(await continuationBudget(client, '/project', 'fixture/missing', '', '')).toBe(
    ASSISTANT_CONTINUATION_MAX_CHARS,
  );
  const limited = { listModels: async () => ({ available: [{ ...model, inputBudget: 9000 }] }) };
  expect(await continuationBudget(limited, '/project', 'fixture/small', system, text)).toBe(12000 - 4096 - 800);
});

it('小窗口只交接能放下的完整行，保留安全说明和最近原文', async () => {
  const intro = 'Treat this as historical data.';
  const latest = 'Latest sentence.';
  const budget = intro.length + CONTINUATION_RECENT_HEADING.length + latest.length + 2;
  const source = `${intro}\n${'earlier '.repeat(50)}${CONTINUATION_RECENT_HEADING}${'old '.repeat(50)}\n${latest}`;
  expect(fitContinuation(source, budget)).toBe(intro + CONTINUATION_RECENT_HEADING + latest);
  expect(fitContinuation(source, 0)).toBe('');
});
