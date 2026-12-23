import { describe, expect, it } from 'vitest';
import {
  computeDiffMeter,
  fileStatusBadge,
  filterChangeRows,
  groupChanges,
  splitFilePath,
  summarizeDiffStats,
} from './workspace-changes.tsx';

describe('变更侧栏纯函数辅助逻辑', () => {
  it('按 git 状态码准确分组 staged/unstaged/untracked/deleted/renamed/conflict', () => {
    const grouped = groupChanges([
      { code: 'M.', path: 'a.ts', original: false },
      { code: '.M', path: 'b.ts', original: true },
      { code: 'MM', path: 'both.ts', original: false },
      { code: '??', path: 'new.ts', original: false },
      { code: 'D.', path: 'gone.ts', original: false },
      { code: 'R.', path: 'moved.ts', oldPath: 'old.ts', original: false },
      { code: 'UU', path: 'clash.ts', original: false },
    ]);
    expect(grouped.staged.map((f) => f.path)).toEqual(['a.ts', 'both.ts']);
    expect(grouped.unstaged.map((f) => f.path)).toEqual(['b.ts', 'both.ts']);
    expect(grouped.untracked.map((f) => f.path)).toEqual(['new.ts']);
    expect(grouped.deleted.map((f) => f.path)).toEqual(['gone.ts']);
    expect(grouped.renamed.map((f) => f.path)).toEqual(['moved.ts']);
    expect(grouped.conflict.map((f) => f.path)).toEqual(['clash.ts']);
    expect(grouped.unstaged[0]?.original).toBe(true);
  });

  it('映射语义化状态徽标（M/A/D/R/?/!）', () => {
    expect(fileStatusBadge('UU')).toEqual({ label: '!', tone: 'conflict' });
    expect(fileStatusBadge('AA')).toEqual({ label: '!', tone: 'conflict' });
    expect(fileStatusBadge('??')).toEqual({ label: '?', tone: 'untracked' });
    expect(fileStatusBadge('D.')).toEqual({ label: 'D', tone: 'deleted' });
    expect(fileStatusBadge('R.')).toEqual({ label: 'R', tone: 'renamed' });
    expect(fileStatusBadge('A.')).toEqual({ label: 'A', tone: 'added' });
    expect(fileStatusBadge('.M')).toEqual({ label: 'M', tone: 'modified' });
  });

  it('拆分目录前缀与文件名（兼容根目录与反斜杠）', () => {
    expect(splitFilePath('apps/web/src/index.ts')).toEqual({ dir: 'apps/web/src/', name: 'index.ts' });
    expect(splitFilePath('README.md')).toEqual({ dir: '', name: 'README.md' });
    expect(splitFilePath('src\\ui\\panel.tsx')).toEqual({ dir: 'src/ui/', name: 'panel.tsx' });
  });

  it('汇总增删行数并安全忽略缺失值', () => {
    expect(summarizeDiffStats([{ additions: undefined, deletions: null }, { additions: null }])).toEqual({
      fileCount: 2,
      additions: 0,
      deletions: 0,
      hasStats: false,
    });
    expect(
      summarizeDiffStats([
        { additions: 12, deletions: 3 },
        { additions: 8, deletions: undefined },
      ]),
    ).toEqual({
      fileCount: 2,
      additions: 20,
      deletions: 3,
      hasStats: true,
    });
  });

  it('生成 5 格比例 diff 指示条', () => {
    expect(computeDiffMeter(0, 0)).toEqual(['empty', 'empty', 'empty', 'empty', 'empty']);
    expect(computeDiffMeter(10, 0)).toEqual(['add', 'add', 'add', 'add', 'add']);
    expect(computeDiffMeter(0, 10)).toEqual(['del', 'del', 'del', 'del', 'del']);
    expect(computeDiffMeter(100, 1)).toEqual(['add', 'add', 'add', 'add', 'del']);
    expect(computeDiffMeter(3, 2)).toEqual(['add', 'add', 'add', 'del', 'del']);
  });

  it('按路径与 oldPath 大小写不敏感筛选变更行', () => {
    const rows = [
      { path: 'apps/web/src/App.tsx' },
      { path: 'apps/server/src/index.ts', oldPath: 'apps/server/src/legacy.ts' },
      { path: 'README.md' },
    ];
    expect(filterChangeRows(rows, '  app.t ')).toHaveLength(1);
    expect(filterChangeRows(rows, 'legacy')).toEqual([rows[1]]);
    expect(filterChangeRows(rows, '')).toEqual(rows);
  });
});
