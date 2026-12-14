import {
  AssistantToolName,
  type DevelopmentProposal,
  type DevelopmentSuggestion,
  TranscriptEntryKind as Entry,
  DevelopmentWorkspaceKind as Kind,
  MCP_ASSISTANT_TOOL_PREFIX,
  readDevelopmentProposal,
  type TranscriptEntry,
} from '@aw/shared';
import { readStatus, resolveCommit } from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import { projectConfigSources } from './assistant.project-config.ts';

export async function suggestDevelopment(
  input: DevelopmentSuggestion,
  bound: string | null,
  projects: ReturnType<ProjectsService['list']>,
  trusted: (id: string) => boolean,
) {
  if (input.recommendation === 'task')
    return { instruction: 'Explain why a task would help and ask whether to create it. Do not create it yet.' };
  const matches = input.projectId
    ? projects.filter((p) => p.id === input.projectId || p.name === input.projectId)
    : projects.filter((p) => !bound || p.id === bound);
  const project = matches.length === 1 ? matches[0] : undefined;
  if (!project || (bound && bound !== project.id))
    return {
      instruction: bound
        ? 'Explain that this chat is bound to another project.'
        : 'Ask which project to work on, then propose again. Use the exact name or ID.',
      projects: projects.map(({ id, name }) => ({ id, name })),
    };
  const { id: projectId, repoPath: directory, name: projectName } = project;
  if (!trusted(projectId) && projectConfigSources(directory).length)
    return {
      instruction:
        'Ask the user to review and trust the OpenCode configuration from New development conversation before starting.',
      projectName,
    };
  const status = await readStatus(directory, { readOnly: true, includeUntracked: 'all' });
  const dirty = status.files.length > 0;
  const delivery = input.delivery ?? { mode: 'local' };
  const isolate = status.commit && (dirty || input.branch || 'target' in delivery || !status.branch);
  const kind = input.ref ? Kind.Isolated : (input.workspace ?? (isolate ? Kind.Isolated : Kind.Direct));
  if (kind === Kind.Isolated && !status.commit && !input.ref)
    return { instruction: 'There is no commit to start a worktree from. Ask about using the current directory.' };
  if ('target' in delivery && delivery.target === (input.branch ?? (kind === Kind.Direct ? status.branch : null)))
    return { instruction: 'The merge target would be the working branch. Propose a separate working branch.' };
  const proposal: DevelopmentProposal = {
    projectId,
    projectName,
    directory,
    kind,
    currentBranch: status.branch,
    commit: status.commit,
    dirty,
    ...(input.branch && { branch: input.branch }),
    ...(input.ref && { ref: await resolveCommit(directory, input.ref) }),
    requirement: input.requirement,
    delivery,
  };
  return {
    proposal,
    instruction:
      'Ask a single short question to confirm this plan in the user language. Mention project, working branch (auto-created if isolated without branch), workspace and exact delivery. The user can simply reply 好 or yes. End the turn. No menus or further tools.',
  };
}

// 只消费对上一轮方案的单独肯定答复。附加条件、追问、拒绝均留给助手理解并重新提议。
export function acceptsDevelopment(text: string) {
  const answer = text
    .trim()
    .toLowerCase()
    .replace(/[。！!.，,\s]/gu, '');
  const yes = /^(好[的啊呀嘞]?|行[啊吧]?|可以[的啊]?|同意|确认|没问题|没意见|是的|okay|ok|yes|sure)/u;
  const action = /^(?:就)?(?:直接)?(?:开始(?:开发|改|做)?|执行|动手|改|继续|goahead|proceed|doit)吧?$/u;
  const asProposed = /^(?:就)?(?:按|照)(?:这个(?:方案)?|你说的(?:方案)?|原?计划|方案)(?:来|做|执行|改|办)吧?$/u;
  const rest = answer.replace(yes, '');
  return !!answer && (!rest || action.test(rest) || asProposed.test(rest));
}

export function latestProposal(entries: readonly TranscriptEntry[]) {
  const user = entries.findLast((e) => e.kind === Entry.UserMessage);
  const result = entries.findLast((e) => e.kind === Entry.ToolResult);
  if (
    !user ||
    !result ||
    result.seq <= user.seq ||
    result.data.status !== 'completed' ||
    result.data.tool !== MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment
  )
    return;
  const call = entries.findLast((e) => e.kind === Entry.ToolCall);
  if (!call || call.seq <= user.seq || call.data.callId !== result.data.callId || call.data.tool !== result.data.tool)
    return;
  if (!entries.some((e) => e.seq > result.seq && e.kind === Entry.Text && e.data.text.trim())) return;
  const proposal = readDevelopmentProposal(result.data.output);
  if (proposal) return { proposal, user: user.data };
}
