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
    'For implementation requests, inspect relevant code and propose a plan with paths, steps and verification commands.',
  ],
  [DevelopmentRole.Build]: [
    'Build',
    'When changing code, inspect relevant files first, then implement and verify in this workspace. Report remaining risks.',
  ],
  [DevelopmentRole.Readonly]: ['Read-only', 'When asked about this code, read the relevant files and cite them.'],
} as const;
export function developmentInstructions(agent: DevelopmentAgentDTO) {
  const instructions = descriptions[agent.role][1];
  return agent.builtin ? instructions : `${instructions} ${agent.description}`;
}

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
