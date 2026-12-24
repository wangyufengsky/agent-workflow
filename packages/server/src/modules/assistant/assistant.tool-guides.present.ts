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

function fits(result: GuideDescription | GuideSearchResult, bytes: number) {
  return Buffer.byteLength(JSON.stringify(result)) <= bytes;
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
      'Read an existing report by reviewId. Do not initiate another review to answer questions about prior findings.',
    ];
  if (name === assistantToolName(stopGitReviewOp.id) && fields.reviewId)
    return ['Only running reviews can be stopped. Use the matching reviewId.'];
  if (name !== assistantToolName(startGitReviewOp.id) || !fields.target) return [];
  const hints = [
    'Start a new review only when requested. Use target.kind worktree for pending changes, commit for one revision, branch for a branch, range for changes since the merge base or compare for endpoint differences.',
  ];
  if (targetField(fields.target, 'workspaceId'))
    hints.push(
      'For worktree reviews, let the app resolve the active source. Supply target.workspaceId only for an explicit authorized workspace.',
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

function hintsFor(group: GuideGroup, tools: GuideTool[]) {
  const members = group.tools.filter((tool) => tools.includes(tool));
  const available = new Set(members.flatMap((tool) => Object.keys(tool.inputSchema.properties ?? {})));
  const fields = Object.entries({ ...COMMON_FIELDS, ...group.fields })
    .filter(([field]) => available.has(field))
    .map(([key, meaning]) => `${key} = ${meaning}`);
  return [fields.join(', '), ...members.flatMap(reviewHints)].filter(Boolean);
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
  const routes = direct.length ? { direct } : {};
  const instructions = direct.length ? [DIRECT] : [];
  if (method) instructions.push('Use app_tools describe for other short names or aw- guides in these instructions.');
  const hints = groups.flatMap((group) => hintsFor(group, tools));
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
  return narrowGuide(groups, definitions, method, instructions, scope.maxBytes);
}

function narrowGuide(
  groups: GuideGroup[],
  definition: GuideDescription,
  method: string,
  instructions: string[],
  budget: number,
): GuideDescription {
  const index = [...instructions];
  const names = definition.tools.map((tool) => tool.name);
  if (names.length)
    index.push(`Use app_tools describe with one short name for its complete schema: ${names.join(', ')}.`);
  const narrow: GuideDescription = { ...definition, guide: [...index, method].join('\n'), tools: [], narrow: true };
  if (names.length && fits(narrow, budget)) return narrow;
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
