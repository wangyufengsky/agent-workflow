import { gitChangeFileOp, gitFileOp, gitStageOp, gitStatusOp, gitUnstageOp, listWorktreesOp } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';

it('旧工作台省略目标时保留主目录语义，暂存与撤暂存不影响另外两个工作区', async () => {
  const t = await createTestApp();
  try {
    const {
      project: { id },
      main,
      a,
      b,
    } = await threeCheckouts(t);
    expect(new Set([main.initial.head, a.initial.head, b.initial.head]).size).toBe(3);
    expect((await t.call(listWorktreesOp, { id })).body.items).toHaveLength(3);
    expect((await t.call(gitStatusOp, { id })).body).toMatchObject({ branch: 'main', commit: main.initial.head });
    const path = 'marker.txt';
    expect((await t.call(gitFileOp, { id, path, ref: 'HEAD' })).body).toMatchObject({ content: 'MAIN_COMMIT\n' });
    expect((await t.call(gitChangeFileOp, { id, path, side: 'unstaged' })).body).toMatchObject({
      diff: expect.stringContaining('MAIN_DIRTY'),
    });
    const checkOthers = async () => {
      expect(await a.snapshot()).toEqual(a.initial);
      expect(await b.snapshot()).toEqual(b.initial);
    };
    expect((await t.call(gitStageOp, { id, paths: [path] })).status).toBe(204);
    expect(await main.git('show', ':marker.txt')).toBe('MAIN_DIRTY');
    await checkOthers();
    expect((await t.call(gitUnstageOp, { id, paths: [path] })).status).toBe(204);
    expect(await main.snapshot()).toEqual(main.initial);
    await checkOthers();
  } finally {
    await t.close();
  }
});
