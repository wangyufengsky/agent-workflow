import { randomUUID } from 'node:crypto';
import { AppError, type DevelopmentAgentDTO, DevelopmentRole, ErrorCode, type SaveDevelopmentAgent } from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import { developmentPermissionRules } from '../opencode/index.ts';
import { roleMayCall } from './assistant.capabilities.ts';
import { assertDelegationScope } from './assistant.collaboration-scope.ts';
import type { DevelopmentRepo } from './assistant.development.repo.ts';
import type { Conversation } from './assistant.repo.ts';
import { builtinGuideNames } from './assistant.tool-guides.ts';

const descriptions = {
  [DevelopmentRole.Plan]: [
    'Plan',
    'Inspect the project and prepare an implementation plan, including files and verification commands. Do not edit files.',
  ],
  [DevelopmentRole.Build]: [
    'Build',
    'Implement the requested change in the development workspace. Verify the result and report remaining risks.',
  ],
  [DevelopmentRole.Readonly]: [
    'Read-only',
    'Answer questions about the current code with file references. Do not edit files or execute commands.',
  ],
} as const;
function capabilities(role: DevelopmentRole) {
  const tools = developmentPermissionRules(role)
    .filter((rule) => rule.action !== 'deny')
    .map((rule) => rule.permission);
  return { tools, builtinSkillNames: builtinGuideNames((name) => roleMayCall(name, role)) };
}
const builtin = Object.values(DevelopmentRole).map(
  (role): DevelopmentAgentDTO => ({
    id: role,
    role,
    name: descriptions[role][0],
    description: descriptions[role][1],
    prompt: '',
    builtin: true,
    modelPreference: null,
    ...capabilities(role),
  }),
);
export function createDevelopmentAgents(
  repo: DevelopmentRepo,
  db: DbExecutor,
  project: (id: string) => unknown,
  busy: (id: string) => boolean,
  publishOwners: (owners: Conversation[]) => void,
) {
  const denied = (id: string) =>
    new AppError(ErrorCode.AssistantAgentUnavailable, 'Unavailable development agent', { id });
  function all(projectId?: string) {
    return [
      ...builtin,
      ...repo.agents(projectId).map((agent) => ({ ...agent, builtin: false, ...capabilities(agent.role) })),
    ];
  }
  function find(id: string, projectId: string | null) {
    const preset = builtin.find((item) => item.id === id);
    if (preset) return preset;
    const agent = repo.agent(id);
    if (!agent || (agent.projectId !== undefined && agent.projectId !== projectId)) throw denied(id);
    return { ...agent, builtin: false, ...capabilities(agent.role) };
  }
  return {
    all,
    find,
    save(input: SaveDevelopmentAgent) {
      const { projectId } = input;
      if (projectId !== undefined) project(projectId);
      const id = input.id ?? randomUUID();
      const owners = input.id ? repo.owners(id) : [];
      if (
        input.id &&
        (!repo.agent(id) ||
          owners.some((owner) => busy(owner.id) || (projectId !== undefined && projectId !== owner.projectId)))
      )
        throw denied(id);
      if (owners.length)
        assertDelegationScope(
          db,
          owners.map((owner) => owner.id),
          input.role,
        );
      repo.save(id, input);
      if (owners.length) publishOwners(owners);
      return find(id, projectId ?? null);
    },
    remove(id: string) {
      if (!repo.agent(id) || repo.owners(id).length) throw denied(id);
      repo.removeAgent(id);
    },
  };
}
