import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type ParseError, parse } from 'jsonc-parser';
import { z } from 'zod';

// OpenCode 1.19.0 在目录初始化时合并项目配置，还会在 .opencode 中安装依赖、扫描插件和工具。
// 仅查看来源名称，元数据预览不启动实例、不执行配置，也不跟随项目放置的链接。
export function projectConfigSources(directory: string): string[] {
  return ['opencode.json', 'opencode.jsonc', '.opencode'].filter(
    (path) => lstatSync(join(directory, path), { throwIfNoEntry: false }) !== undefined,
  );
}

// 只在工具面板比对可信工作区的静态声明。进程注入、变量替换等无法核实时不猜来源。
export function projectMcpNames(directory: string, effective: Record<string, unknown> = {}) {
  const names = new Set<string>();
  if (!Object.keys(effective).length) return names;
  const schema = z.object({ mcp: z.record(z.string(), z.unknown()) });
  for (const folder of [directory, join(directory, '.opencode')]) {
    for (const file of ['opencode.json', 'opencode.jsonc']) {
      const path = join(folder, file);
      try {
        if (
          !lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ||
          !lstatSync(path, { throwIfNoEntry: false })?.isFile()
        )
          continue;
        const errors: ParseError[] = [];
        const config = schema.safeParse(parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true }));
        if (!config.success || errors.length) continue;
        for (const [name, entry] of Object.entries(config.data.mcp))
          if (isDeepStrictEqual(entry, effective[name])) names.add(name);
      } catch {
        // 宿主缓存可继续使用，来源仅供展示。
      }
    }
  }
  return names;
}
