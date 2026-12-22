import { describe, expect, it } from 'vitest';
import {
  highlightMarkdownLines,
  highlightWorkspaceFile,
  isMarkdownFile,
  MAX_HIGHLIGHT_BYTES,
  MAX_HIGHLIGHT_LINES,
  shouldSkipHighlight,
} from './code-highlight.ts';

describe('isMarkdownFile', () => {
  it('识别常见 Markdown 扩展名且忽略大小写', () => {
    expect(isMarkdownFile('README.md')).toBe(true);
    expect(isMarkdownFile('docs/说明.MD')).toBe(true);
    expect(isMarkdownFile('pages/guide.mdx')).toBe(true);
    expect(isMarkdownFile('notes\\spec.Markdown')).toBe(true);
  });

  it('排除非 Markdown 文件与无扩展名文件', () => {
    expect(isMarkdownFile('src/app.ts')).toBe(false);
    expect(isMarkdownFile('config/application.yml')).toBe(false);
    expect(isMarkdownFile('Makefile')).toBe(false);
    expect(isMarkdownFile('README.md.bak')).toBe(false);
  });
});

describe('shouldSkipHighlight', () => {
  it('普通代码文件允许高亮', () => {
    expect(shouldSkipHighlight('server:\n  port: 8080\n')).toBe(false);
  });

  it('超过行数上限时跳过高亮', () => {
    const manyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, (_, i) => `line ${i}`).join('\n');
    expect(shouldSkipHighlight(manyLines)).toBe(true);
  });

  it('超过 UTF-8 字节上限时跳过高亮', () => {
    const largeAscii = 'a'.repeat(MAX_HIGHLIGHT_BYTES + 1);
    expect(shouldSkipHighlight(largeAscii)).toBe(true);
    const largeUtf8 = '中'.repeat(Math.ceil(MAX_HIGHLIGHT_BYTES / 3) + 1);
    expect(shouldSkipHighlight(largeUtf8)).toBe(true);
  });
});

describe('highlightMarkdownLines', () => {
  it('保留每行原文且为标题、围栏代码块、引用、列表、行内代码与粗体着色', () => {
    const source = [
      '# 主标题',
      '',
      '> 引用 **重点** 与 `code`',
      '- [x] 完成 [文档](https://example.com)',
      '```yaml',
      'server: 8080',
      '```',
      '---',
    ].join('\n');

    const lines = highlightMarkdownLines(source);
    const raw = source.split('\n');
    expect(lines).toHaveLength(raw.length);
    lines.forEach((tokens, index) => {
      expect(tokens.map((t) => t.content).join('')).toBe(raw[index]);
    });

    expect(lines[0]).toEqual([
      { content: '#', color: 'var(--syntax-token-punctuation)' },
      { content: ' 主标题', color: 'var(--syntax-token-keyword)' },
    ]);
    expect(lines[2]?.some((t) => t.content === '> ' && t.color === 'var(--syntax-token-punctuation)')).toBe(true);
    expect(lines[2]?.some((t) => t.content === '重点' && t.color === 'var(--syntax-token-constant)')).toBe(true);
    expect(lines[2]?.some((t) => t.content === '`code`' && t.color === 'var(--syntax-token-string)')).toBe(true);
    expect(lines[3]?.some((t) => t.content === '-' && t.color === 'var(--syntax-token-keyword)')).toBe(true);
    expect(lines[3]?.some((t) => t.content === '[x] ' && t.color === 'var(--syntax-token-constant)')).toBe(true);
    expect(lines[3]?.some((t) => t.content === 'https://example.com' && t.color === 'var(--syntax-token-link)')).toBe(
      true,
    );
    expect(lines[4]).toEqual([
      { content: '```', color: 'var(--syntax-token-punctuation)' },
      { content: 'yaml', color: 'var(--syntax-token-constant)' },
    ]);
    expect(lines[5]).toEqual([{ content: 'server: 8080', color: 'var(--syntax-token-function)' }]);
    expect(lines[6]).toEqual([{ content: '```', color: 'var(--syntax-token-punctuation)' }]);
    expect(lines[7]).toEqual([{ content: '---', color: 'var(--syntax-token-punctuation)' }]);
  });

  it('未闭合标记保持原文不丢失', () => {
    const line = '保留 `未闭合 与 **粗体';
    const [tokens] = highlightMarkdownLines(line);
    expect(tokens?.map((t) => t.content).join('')).toBe(line);
  });
});

describe('highlightWorkspaceFile', () => {
  it('超大 Markdown 与超大代码文件均回退为 null', async () => {
    const oversized = 'x'.repeat(MAX_HIGHLIGHT_BYTES + 1);
    await expect(highlightWorkspaceFile('README.md', oversized)).resolves.toBeNull();
    await expect(highlightWorkspaceFile('src/App.java', oversized)).resolves.toBeNull();
  });

  it('不支持高亮的纯文本扩展名返回 null', async () => {
    await expect(highlightWorkspaceFile('notes.txt', 'hello')).resolves.toBeNull();
  });
});
