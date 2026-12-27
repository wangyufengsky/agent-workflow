import { expect, it } from 'vitest';
import { generated, generatedEntries } from './file-scope.ts';
import { indexFiles, linkParts, messageLinks, replyTarget, resolveFile } from './message-links.ts';

const project = { projectId: 'sample' };
const index = indexFiles([
  { root: generated, path: '报告.md', absolute: '/out/报告.md' },
  { root: project, path: 'docs/报告.md', absolute: 'C:/project/docs/报告.md' },
  { root: project, path: 'src/foo.ts' },
  { root: project, path: 'docs/说明 1.md' },
]);

it('同名文件保留来源，带行号、编码、盘符的路径按完整位置匹配', () => {
  expect(resolveFile(index, '报告.md')?.matches).toHaveLength(2);
  expect(resolveFile(index, 'file:///C:/project/docs/报告.md')?.matches).toMatchObject([{ root: project }]);
  expect(resolveFile(index, './docs/说明%201.md')?.matches).toMatchObject([{ path: 'docs/说明 1.md' }]);
  expect(resolveFile(index, 'src\\foo.ts:4:2')?.position).toEqual({ line: 4, column: 2 });
  expect(resolveFile(index, '/tmp/报告.md')).toBeUndefined();
  expect(resolveFile(index, '../foo.ts')).toBeUndefined();
  expect(resolveFile(index, '%FF')).toBeUndefined();
});

it('中文断句、网页和文件名混排不改变原文，浏览器只接受合法的网页地址', () => {
  const text =
    '请打开foo.ts或查看（https://site.test/a(b)?p=1#x）。另见 报告.md，https://a:b@site.test 和 javascript:alert(1)';
  const parts = linkParts(text, index);
  expect(parts.map((p) => p.value).join('')).toBe(text);
  expect(parts.filter((p) => p.kind)).toEqual([
    { value: 'foo.ts', kind: 'file' },
    { value: 'https://site.test/a(b)?p=1#x', kind: 'web' },
    { value: '报告.md', kind: 'file' },
  ]);
  expect(linkParts('other/foo.ts foobar.ts', index).some((p) => p.kind)).toBe(false);
});

it('对话目录按相对路径逐层列出，同名目录合并且搜索结果展示路径', () => {
  const files = [{ path: '周报\\一.md' }, { path: '周报/二.md' }, { path: '索引.md' }];
  expect(generatedEntries(files, '', '').items).toEqual([
    { path: '周报', directory: true },
    { path: '索引.md', directory: false },
  ]);
  expect(generatedEntries(files, '周报', '').items).toHaveLength(2);
  expect(generatedEntries(files, '', '一').items).toEqual([{ path: '周报/一.md', directory: false }]);
});

it('中文紧邻文件名或网址时取最长已知文件名，保留目录和原文', () => {
  const value = '请打开报告.md查看，参考docs/报告.md。点击https://intranet.test/a?x=1#top。';
  const parts = linkParts(value, index);
  expect(parts.map((p) => p.value).join('')).toBe(value);
  expect(parts.filter((p) => p.kind)).toEqual([
    { kind: 'file', value: '报告.md' },
    { kind: 'file', value: 'docs/报告.md' },
    { kind: 'web', value: 'https://intranet.test/a?x=1#top' },
  ]);
  expect(linkParts('其他/报告.md', index).some((p) => p.kind)).toBe(false);
});

it('裸工作地址和行内问答引用可打开，保留代码块、原链接及其他路径', () => {
  const id = '974d20ac-b930-4e32-ba0e-ba6646ae7f3a';
  const turn = '8dcdcd23-3f7a-4048-b894-c737dbe51847';
  const cite = `/knowledge/${id}?turn=${turn}&cite=2`;
  const links = [
    `/tasks/${id}`,
    `/tasks/${id}/nodes/${turn}?question=${id}`,
    `/ppt/${id}?slide=${turn}`,
    `/?conversation=${id}&original=true`,
    `/knowledge/${id}?turn=${turn}`,
    `/initiatives/${id}`,
    `/designs/${id}`,
    `/git/reviews/${id}`,
    `/batches/${id}`,
    `/schedules/${id}`,
    `/designs/${id}?targetKind=section&targetId=${turn}`,
    `/initiatives/${id}?itemId=${turn}`,
    `/git/reviews/${id}?reportTab=findings&findingId=finding-2`,
    `/batches/${id}?taskId=${turn}`,
    `/schedules/${id}?runId=${turn}`,
  ];
  const markup = messageLinks(index)();
  const line = (value: string) => ({ type: 'text' as const, value });
  const literal = (tagName: string) => ({ type: 'element' as const, tagName, properties: {}, children: [line(cite)] });
  const other = `/tmp${cite} /knowledge/history /ppt/${id}/play //tasks/${id} ${cite}&extra=1 /designs/${id}/edit /git/reviews/pending`;
  const root: Parameters<typeof markup>[0] = {
    children: [line(links.join('、')), literal('code'), literal('pre'), literal('a'), line(other)],
  };
  markup(root);
  expect(
    root.children.flatMap((n) =>
      n.type === 'element' && n.tagName === 'a' && n.properties.href ? [n.properties.href] : [],
    ),
  ).toEqual(links);
  expect(root.children.slice(-4)).toEqual([
    {
      ...literal('code'),
      children: [{ type: 'element', tagName: 'a', properties: { href: cite }, children: [line(cite)] }],
    },
    literal('pre'),
    literal('a'),
    line(other),
  ]);
});

it('数字引文始终保留小标记，只有明确的对象地址才展开并携带定位', () => {
  const id = '974d20ac-b930-4e32-ba0e-ba6646ae7f3a';
  const part = '8dcdcd23-3f7a-4048-b894-c737dbe51847';
  const turn = `/knowledge/${id}?turn=${part}`;
  expect(replyTarget(`${turn}&cite=2`, '[2]')).toEqual({ kind: 'citation', number: '2' });
  expect(replyTarget(turn, '[1]')).toEqual({ kind: 'citation', number: '1' });
  expect(replyTarget(`${turn}&cite=2`, '查看原文')).toBeUndefined();
  expect(replyTarget(turn, '查看问答')).toEqual({ kind: 'knowledge_conversation', id, turnId: part });
  expect(replyTarget(`/ppt/${id}?slide=${part}`)).toEqual({ kind: 'deck', id, slideId: part });
  expect(replyTarget(`/tasks/${id}/nodes/${part}`)).toEqual({ kind: 'task', id, nodeId: part });
  expect(replyTarget(`/?conversation=${id}&original=true`)).toEqual({ kind: 'conversation', id });
  expect(replyTarget(`/git/reviews/${id}?reportTab=findings&findingId=finding-2`)).toEqual({
    kind: 'git_review',
    id,
    tab: 'findings',
    findingId: 'finding-2',
  });
  expect(replyTarget(`/designs/${id}?targetKind=transaction&targetId=flow-9`)).toEqual({
    kind: 'design',
    id,
    targetKind: 'transaction',
    targetId: 'flow-9',
  });
  for (const [path, kind] of [
    ['initiatives', 'initiative'],
    ['designs', 'design'],
    ['git/reviews', 'git_review'],
    ['batches', 'batch'],
    ['schedules', 'schedule'],
  ]) {
    expect(replyTarget(`/${path}/${id}`)).toEqual({ kind, id });
    expect(replyTarget(`/${path}/${id}?extra=1`)).toBeUndefined();
    expect(replyTarget(`https://example.org/${path}/${id}`)).toBeUndefined();
  }
});

it('回复里的本地会话、任务和文稿页参数使用原件地址，其他路径和外链不变', () => {
  const id = '974d20ac-b930-4e32-ba0e-ba6646ae7f3a';
  const child = `conversation=${id}&original=true`;
  const task = `/?task=${id}`;
  const slide = '8dcdcd23-3f7a-4048-b894-c737dbe51847';
  const page = `/?ppt=${id}&slide=${slide}`;
  const path = `/conversation/${id}`;
  const other = [
    `/?conversation=${id}`,
    `${path}?find=1`,
    '/conversation/unknown',
    `https://example.org${path}`,
    `/inbox?task=${id}`,
    `https://example.org${task}`,
    `${task}&q=1`,
    `${page}&q=1`,
    `https://example.org${page}`,
  ];
  const markup = messageLinks(index)();
  const root: Parameters<typeof markup>[0] = {
    children: [`/${child}`, path, task, page, ...other].map((href) => ({
      type: 'element',
      tagName: 'a',
      properties: { href },
      children: [{ type: 'text', value: '原件' }],
    })),
  };
  markup(root);
  expect(root.children.map((node) => node.type === 'element' && node.properties.href)).toEqual([
    `/?${child}`,
    `/?${child}`,
    `/tasks/${id}`,
    `/ppt/${id}?slide=${slide}`,
    ...other,
  ]);
});
