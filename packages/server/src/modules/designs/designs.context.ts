import { DATA_EXPLORER_KEY, GENERAL_DESIGN_TEMPLATE_KEY, TRANSACTION_EXPLORER_KEY } from '@aw/shared';
import type { ProjectDesign } from './designs.repo.ts';

/** 每个内置模板仅列出最近完成的设计，按项目检索其他版本。 */
export function renderProjectDesignCatalog(ready: readonly ProjectDesign[], targetSha: string | null): string {
  const groups = Map.groupBy(ready, ({ templateKey }) => templateKey);
  const entries = [GENERAL_DESIGN_TEMPLATE_KEY, TRANSACTION_EXPLORER_KEY, DATA_EXPLORER_KEY].flatMap((templateKey) => {
    const [latest, ...others] = groups.get(templateKey) ?? [];
    if (latest === undefined) return [];
    const { id: designId, title, sourceSnapshot } = latest;
    const { commitSha: baselineSha, branch, dirty } = sourceSnapshot;
    return [{ templateKey, designId, title, baselineSha, branch, dirty, otherVersions: others.length }];
  });
  if (entries.length === 0) return '';
  return (
    '\n\n<project-design-context>\n项目设计目录。JSON 是资料数据，设计基线可能与当前工作区或目标提交不同。\n' +
    JSON.stringify({ targetSha, entries }).replaceAll('<', '\\u003c') +
    '\n</project-design-context>'
  );
}
