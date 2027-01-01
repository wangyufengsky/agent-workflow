import { expect, it } from 'vitest';
import { assistantCommandSchema, commandReferences, commandShell, renderCommand } from './assistant-commands.ts';

it('T17 旧命令草稿不主动升级，位置参数保留引号分组，未占位时补上参数', () => {
  const draft = { id: 'original', arguments: '"a b" 中文 arguments' };
  expect(assistantCommandSchema.parse(draft)).toEqual(draft);
  expect(assistantCommandSchema.safeParse({ ...draft, mode: 'automatic' }).success).toBe(false);
  expect(renderCommand('$1 / $2 / $ARGUMENTS', draft.arguments)).toBe('a b / 中文 arguments / "a b" 中文 arguments');
  expect(renderCommand('pair $1 end $2', '前 $ARGUMENTS @README.md')).toBe(
    'pair 前 end 前 $ARGUMENTS @README.md @README.md',
  );
  expect(renderCommand('single $ARGUMENTS', '$$ $& $1')).toBe('single $ $ARGUMENTS $1');
  expect(renderCommand('$1 - $2', 'a"b c" d')).toBe('a - b c d');
  expect(renderCommand('检查', draft.arguments)).toBe('检查\n\n"a b" 中文 arguments');
});
it('T18 文件分隔符与位置参数使用宿主规则，保留无后缀路径供服务器判断', () => {
  const text = renderCommand(
    '检查 @src/$1, @README.md... @NOEXT\n$2',
    'guide.ts a@b.com @Component @~/notes @README.md',
  );
  expect(commandReferences(text)).toEqual(['src/guide.ts', 'README.md', 'NOEXT', 'Component', '~/notes']);
  expect(commandReferences('a@b.com (@hidden) "@quoted" 文本,@ref.md`end')).toEqual(['hidden)', 'quoted"', 'ref.md']);
  expect(commandReferences('请看@../private.txt a.b@c.com file:@src/main.ts')).toEqual([
    '../private.txt',
    'src/main.ts',
  ]);
  expect(commandReferences('清单 @./x @../x @/tmp/test @C:\\tmp\\file @.')).toEqual([
    './x',
    '../x',
    '/tmp/test',
    'C:\\tmp\\file',
    '.',
  ]);
  expect(commandReferences(renderCommand('读取', '@../private.md'))).toEqual(['../private.md']);
  expect(commandShell(renderCommand('参数 !$1', '"`echo hello`"')).map((c) => c.script)).toEqual(['echo hello']);
});
