import {
  AppError,
  assistantToolName,
  ErrorCode,
  getGitReviewOp,
  listGitReviewsOp,
  startGitReviewOp,
  stopGitReviewOp,
} from '@aw/shared';
import type {
  GuideDescription,
  GuideGroup,
  GuideSearchResult,
  GuideTool,
  ToolGuideScope,
} from './assistant.tool-guides.types.ts';

const DIRECT =
  'For names under direct, use the corresponding tools exactly as advertised by this runtime. Do not pass them to app_call.';
const MAX_MATCHES = 10;
// OpenCode 1.19 默认在 50 KiB 截断工具输出。调用端还可传入更小的窗口或配置限制。
const MAX_OUTPUT_BYTES = 50 * 1024;

function fits(result: GuideDescription | GuideSearchResult, bytes: number) {
  return Buffer.byteLength(JSON.stringify(result)) <= Math.min(bytes, MAX_OUTPUT_BYTES);
}

function overBudget(): never {
  throw new AppError(
    ErrorCode.AttemptContextBudget,
    'This model window cannot fit the complete definition or guide. Free context or use a larger window.',
  );
}

export function presentMatches(items: GuideSearchResult['items'], index: boolean, budget: number): GuideSearchResult {
  const hits = index ? items : items.slice(0, MAX_MATCHES);
  const result: GuideSearchResult = { items: hits, ...(hits.length < items.length && { narrow: true }) };
  if (fits(result, budget)) return result;
  // 紧张时先保留所有可达名称。再放不下时只给可容纳的候选，并明确提示缩小查询。
  const compact: GuideSearchResult = { items: [], narrow: true };
  for (const { name } of hits) {
    compact.items.push({ name, description: '' });
    if (!fits(compact, budget)) {
      compact.items.pop();
      break;
    }
  }
  if (!compact.items.length) return overBudget();
  return compact;
}

function targetField(target: unknown, field: string): boolean {
  if (!target || typeof target !== 'object') return false;
  if (
    'properties' in target &&
    target.properties &&
    typeof target.properties === 'object' &&
    Object.hasOwn(target.properties, field)
  )
    return true;
  return (
    ('oneOf' in target && Array.isArray(target.oneOf) && target.oneOf.some((option) => targetField(option, field))) ||
    ('anyOf' in target && Array.isArray(target.anyOf) && target.anyOf.some((option) => targetField(option, field)))
  );
}

/** 历史结果使用业务 ID。切换会话工作区不改变已有审查的依据。 */
function reviewHints({ name, inputSchema }: GuideTool) {
  const fields = inputSchema.properties ?? {};
  if (name === assistantToolName(listGitReviewsOp.id))
    return ['For a previous review, find the existing report in project history, newest first.'];
  if (name === assistantToolName(getGitReviewOp.id) && fields.reviewId)
    return [
      'Read an existing report by reviewId. Wait for its result before a conditional fallback. Keep temporary IDs in conversation history. Preserve the recorded source, distinguish it from the current checkout and never start a new review to answer a history question.',
    ];
  if (name === assistantToolName(stopGitReviewOp.id) && fields.reviewId)
    return ['Only running reviews can be stopped. Use the matching reviewId.'];
  if (name !== assistantToolName(startGitReviewOp.id) || !fields.target) return [];
  const hints = [
    'Reviews inherit this conversation’s permission mode. Once started, end the turn without polling. The result returns automatically.',
    'Only for a requested new review, submit the target directly. The reviewer gathers the diff, so skip preliminary shell and file reads. Use target.kind worktree for pending changes and put the topic in focus. Use commit for one revision, branch for a branch, range for changes since the merge base or compare for endpoint differences.',
  ];
  if (targetField(fields.target, 'workspaceId'))
    hints.push(
      'For worktree reviews, let the app resolve the active source. If several checkouts fit, show their branches and ask which one first. Supply target.workspaceId only for an explicit authorized workspace. Check the returned workspace, branch and commit. Never substitute the main checkout for an unavailable worktree.',
    );
  if (targetField(fields.target, 'main'))
    hints.push(
      'Use target.main=true only for an explicit request for the main checkout, without another target selector.',
    );
  return hints;
}

const COMMON_FIELDS: Readonly<Record<string, string>> = {
  projectId: 'project ID',
  taskId: 'task ID',
  attachment_id: 'attachment in this conversation',
  cursor: 'continuation from the preceding result',
  workspaceId: 'explicit authorized workspace, when requested',
};

function hintsFor(group: GuideGroup, availableTools: GuideTool[], safeText: (text: string) => string) {
  const members = group.tools.filter((tool) => availableTools.includes(tool));
  const available = new Set(members.flatMap((tool) => Object.keys(tool.inputSchema.properties ?? {})));
  const fields = Object.entries({ ...COMMON_FIELDS, ...group.fields })
    .filter(([field]) => available.has(field))
    .map(([key, meaning]) => `${key} = ${meaning}`);
  const instructions = members.flatMap(({ name }) => safeText(group.tips.get(name) ?? '').split('\n'));
  if (members.some((tool) => targetField(tool.inputSchema.properties?.checkout, 'workspaceId')))
    instructions.push(
      'Resolve Git evidence in the authorized checkout. Use an explicit registered workspace ID only for the selected workspace. Never retry against main when a worktree fails. Separate pending edits, staged content and committed history.',
    );
  if (available.has('workspaceId'))
    instructions.push(
      'Keep the chosen code source distinct from frozen materials and existing object IDs. Reuse the original workspace for later evidence. Never substitute the project main directory if that source is unavailable.',
    );
  return [fields.join(', '), ...members.flatMap(reviewHints), ...instructions].filter(Boolean);
}

export function presentGuide(
  groups: GuideGroup[],
  selected: GuideTool | undefined,
  method: string,
  safeText: (text: string) => string,
  scope: ToolGuideScope,
): GuideDescription {
  const members = selected ? [selected] : groups.flatMap((group) => group.tools);
  const direct = members.filter((tool) => scope.direct.has(tool.name)).map((tool) => tool.name);
  const tools = members.filter((tool) => !scope.direct.has(tool.name));
  const hints = groups.flatMap((group) => hintsFor(group, members, safeText));
  // 正文可以引用别组的直连工具。使用短名索引指明正确入口，不在这里再给一份定义。
  if (method) {
    for (const name of method.match(/\b[a-z]\w*_\w+\b/gi) ?? []) {
      if (scope.visible.has(name) && scope.direct.has(name) && !direct.includes(name)) direct.push(name);
    }
  }
  const routes = direct.length ? { direct } : {};
  const instructions = direct.length ? [DIRECT] : [];
  if (method) instructions.push('Use app_tools describe for other short names or aw- guides in these instructions.');
  const guide =
    [...new Set([...instructions, ...hints, method])].filter(Boolean).join('\n') ||
    'Pass one of these short names and its arguments to app_call.';
  const schemas = tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
  const details = tools.map(({ name, inputSchema, description }) => {
    const purpose = safeText((description ?? '').replace(/(?<=[.!?]) +/g, '\n')).replaceAll('\n', ' ');
    return { name, inputSchema, ...(purpose && { description: purpose }) };
  });
  const full = { guide, tools: details, ...routes };
  if (fits(full, scope.maxBytes)) return full;
  const definitions = { guide, tools: schemas, ...routes };
  if (fits(definitions, scope.maxBytes)) return definitions;
  if (selected || (schemas.length === 1 && !method)) {
    const single = { guide: instructions.join('\n'), tools: schemas, ...routes };
    return fits(single, scope.maxBytes) ? single : overBudget();
  }
  return narrowGuide(groups, definitions, method, instructions, scope);
}

function narrowGuide(
  groups: GuideGroup[],
  definition: GuideDescription,
  method: string,
  instructions: string[],
  scope: ToolGuideScope,
): GuideDescription {
  const budget = scope.maxBytes;
  const names = definition.tools.map((tool) => tool.name);
  const selection = names.length
    ? `Use app_tools describe with one short name for its complete schema: ${names.join(', ')}.`
    : '';
  const index = [...instructions, selection].filter(Boolean);
  // 先移除整批参数，尽量保留操作提示、方法和工作区约束。
  const narrow: GuideDescription = {
    ...definition,
    guide: [definition.guide, selection].filter(Boolean).join('\n'),
    tools: [],
    narrow: true,
  };
  if (fits(narrow, budget)) return narrow;
  narrow.guide = [...index, method].join('\n');
  if (fits(narrow, budget)) return narrow;
  if (scope.preload) return overBudget();
  if (groups.length > 1) {
    const sections: GuideDescription = {
      guide: `Use app_tools describe for a smaller section: ${groups.map((group) => group.name).join(', ')}.`,
      tools: [],
      narrow: true,
    };
    if (fits(sections, budget)) return sections;
  }
  if (method && names.length) {
    narrow.guide = [...index, 'Full guidance requires a larger model window.'].join('\n');
    if (fits(narrow, budget)) return narrow;
  }
  return overBudget();
}
