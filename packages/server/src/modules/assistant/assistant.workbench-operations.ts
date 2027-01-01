import {
  API_PREFIX,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  DevelopmentWorkspaceStatus,
  listAssistantCommandsOp,
  listAssistantTerminalsOp,
  listHostSkillsOp,
  previewHostSkillOp,
  terminalRefSchema,
  updateAssistantTerminalOp,
  writeAssistantTerminalOp,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { parseInput } from '../../core/http/errors.ts';
import { implement } from '../../core/operations/operations.ts';
import { listAssistantCommands } from './assistant.commands.ts';
import type { AssistantService } from './assistant.service.ts';

export function workbenchOperations(assistant: AssistantService) {
  const terminals = assistant.terminals;
  return [
    implement(listHostSkillsOp, async ({ id }) => ({ items: (await assistant.hostSkillsAt(id)).list() })),
    implement(previewHostSkillOp, async ({ id, name }) => (await assistant.hostSkillsAt(id)).preview(name)),
    implement(listAssistantCommandsOp, ({ id }) => {
      const workspace = id ? assistant.get(id).workspace : undefined;
      return {
        items: listAssistantCommands(
          workspace?.trusted && workspace.status === DevelopmentWorkspaceStatus.Ready ? workspace.directory : undefined,
        ),
      };
    }),
    implement(listAssistantTerminalsOp, async ({ id, activeId }) => {
      assistant.get(id);
      return { items: await terminals.inspect(id, activeId) };
    }),
    implement(createAssistantTerminalOp, ({ id }) => terminals.create(id)),
    implement(updateAssistantTerminalOp, terminals.update),
    implement(writeAssistantTerminalOp, terminals.write),
    implement(closeAssistantTerminalOp, terminals.close),
  ];
}
export function registerTerminalRoutes(server: FastifyInstance, assistant: AssistantService) {
  server.get(API_PREFIX + '/assistant/conversations/:id/terminals/:terminalId/output', async (req, reply) => {
    const output = assistant.terminals.output(parseInput(terminalRefSchema, req.params));
    return reply.type('application/octet-stream').header('Cache-Control', 'no-store').send(output);
  });
}
