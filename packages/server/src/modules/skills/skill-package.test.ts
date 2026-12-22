import { ErrorCode } from '@aw/shared';
import { expect, it } from 'vitest';
import { checkSize } from './skill-package.ts';

it('技能包累计大小允许达到 128 MiB，超出一个字节时指明触发限制的文件', () => {
  const limit = 128 * 1024 * 1024;
  const path = 'lib/converter.jar';
  expect(() => checkSize(limit, 2, path)).not.toThrow();
  expect(() => checkSize(limit + 1, 2, path)).toThrowError(
    expect.objectContaining({ code: ErrorCode.SkillInvalid, details: { reason: 'size', path } }),
  );
});
