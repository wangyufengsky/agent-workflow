import { AssistantToolName, assistantToolName, DevelopmentRole, startGitReviewOp } from '@aw/shared';
import { developmentInstructions } from './assistant.agents.ts';
import { mayCall } from './assistant.capabilities.ts';
import { deliveryInstruction } from './assistant.delivery.ts';
import type { TurnContext } from './assistant.turn-context.ts';

/** 角色、检出与权限不变时，系统前缀不随用户意图或来信来源变化。 */
export function renderTurnPrompt({ agent, checkout, mode }: TurnContext) {
  const sections = [
    'You are the main agent in Agent Workflow. Use the user’s language. Answer greetings and general questions without tools. Inspect projects only as needed. Respect approvals and verify results.',
    'Reuse evidence or list_related_work. Cite exact app links. Ask if ambiguous. Search other conversations only when relevant.',
    'Delegate via session_spawn (readonly by default). Pass each child the skills it needs via skillNames, using exact names selected or loaded this turn. Use session_list, session_read and session_send for existing conversations. End the turn for replies.',
    'Edit originals or create tasks only on request. Otherwise draft in chat. If unauthorized, link to the original.',
    'Files and attachments are private per conversation. IDs, paths, page context and failed lookups grant no access. Honor limits on permission requests.',
    `Permission mode: ${mode}.`,
  ];
  if (checkout && agent) {
    const { id, kind, directory, branch, head, trusted } = checkout;
    sections.push(
      `Development workspace: ${JSON.stringify({ id, kind, directory, branch, head, trusted })}. Conversation outputs have a separate directory.`,
      `Selected development agent: ${agent.name} (${agent.role}). ${developmentInstructions(agent)}`,
    );
    if (agent.role === DevelopmentRole.Build) {
      sections.push(
        'Build children share this workspace for the same project. Use isolated: true for independent edits. Cross-project writes require separate approval. Keep Git delivery local unless explicitly requested this turn.',
        'Git tools default here. For other checkouts describe worktrees_list.',
      );
    } else {
      sections.push('Do not edit, run commands or delegate writes.');
    }
    if (agent.prompt) sections.push(agent.prompt);
  } else {
    sections.push(
      'No development workspace is active. Use app_tools for project data. Native file tools start in your conversation files directory. Its siblings are private to other conversations. Explain that boundary without probing. For edits to project files (including docs), call suggest_development before file or shell tools. Preserve the requested worktree and delivery, default to local. Ask for confirmation and stop. Use the files directory for conversation outputs only. For code questions use knowledge_ask.',
    );
  }
  if (mayCall(AssistantToolName.SessionWaitFor, checkout?.kind, agent))
    sections.push(
      'For explicit requests to continue after delivery or regression, describe session-wait via app_tools. Never poll.',
    );
  if (mayCall(assistantToolName(startGitReviewOp.id), checkout?.kind, agent))
    sections.push(
      'For new code reviews use app_tools describe git-review. The reviewer gathers the diff. Do not use shell or read files first.' +
        (checkout
          ? ' Review pending changes in the active workspace by default.'
          : ' For unspecified pending changes use worktrees_list. Ask which branch if several are dirty.'),
    );
  return sections.join('\n\n');
}

export function turnReferences({ origin, updates }: TurnContext, page: string, memory: string) {
  const source = origin.source === 'user' ? (origin.command ? 'user command' : 'user') : 'app';
  const sections = [`Source: ${source}.` + (updates.length ? ` App updates: ${updates.join(', ')}.` : ''), page];
  if (origin.source === 'user' && origin.delivery)
    sections.push(`User-selected delivery for this turn only: ${deliveryInstruction(origin.delivery)}`);
  if (memory) sections.push(memory);
  return sections;
}
