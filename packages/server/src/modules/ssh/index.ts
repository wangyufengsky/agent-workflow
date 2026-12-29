import {
  API_PREFIX,
  closeSshTerminalOp,
  connectSshServerOp,
  disconnectSshServerOp,
  listSshServersOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  removeSshServerOp,
  saveSshServerOp,
  terminalRefSchema,
  testSshServerOp,
  updateSshTerminalOp,
  writeSshTerminalOp,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { parseInput } from '../../core/http/errors.ts';
import { implement } from '../../core/operations/operations.ts';
import { createSshService, type SshDeps } from './ssh.service.ts';

export type { SshService } from './ssh.service.ts';
export function createSshModule(deps: SshDeps) {
  const service = createSshService(deps);
  const terminals = service.terminals;
  return {
    service,
    operations: [
      implement(listSshServersOp, () => service.list()),
      implement(saveSshServerOp, service.save),
      implement(testSshServerOp, service.test),
      implement(connectSshServerOp, service.connect),
      implement(disconnectSshServerOp, ({ id }) => service.disconnect(id)),
      implement(removeSshServerOp, ({ id }) => service.remove(id)),
      implement(listSshTerminalsOp, ({ id }) => ({ items: terminals.list(id) })),
      implement(openSshTerminalOp, ({ id }) => terminals.open(id)),
      implement(updateSshTerminalOp, terminals.update),
      implement(writeSshTerminalOp, terminals.write),
      implement(closeSshTerminalOp, terminals.close),
    ],
    registerRoutes(server: FastifyInstance) {
      server.get(`${API_PREFIX}/ssh/servers/:id/terminals/:terminalId/output`, async (req, reply) => {
        const output = terminals.output(parseInput(terminalRefSchema, req.params));
        return reply.type('application/octet-stream').header('Cache-Control', 'no-store').send(output);
      });
    },
  };
}
