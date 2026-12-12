import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// OpenCode 1.19.0 在目录初始化时合并项目配置，还会在 .opencode 中安装依赖、扫描插件和工具。
// 仅查看来源名称，元数据预览不启动实例、不执行配置，也不跟随项目放置的链接。
export function projectConfigSources(directory: string): string[] {
  return ['opencode.json', 'opencode.jsonc', '.opencode'].filter(
    (path) => lstatSync(join(directory, path), { throwIfNoEntry: false }) !== undefined,
  );
}
