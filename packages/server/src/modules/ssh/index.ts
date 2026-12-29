import {
  API_PREFIX,
  AppError,
  browseSshOp,
  cancelSshTransferOp,
  closeSshTerminalOp,
  connectSshServerOp,
  disconnectSshServerOp,
  ErrorCode,
  listSshServersOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  removeSshServerOp,
  saveSshServerOp,
  sshDownloadOp,
  sshExecOp,
  sshListFilesOp,
  sshListServersOp,
  sshReadFileOp,
  sshRefSchema,
  sshUploadOp,
  terminalRefSchema,
  testSshServerOp,
  transferSshOp,
  updateSshTerminalOp,
  writeSshTerminalOp,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { parseInput } from '../../core/http/errors.ts';
import { implement, type OperationExecution } from '../../core/operations/operations.ts';
import { createSshService, type SshDeps } from './ssh.service.ts';

export type { SshFileAccess } from './ssh.files.ts';
export type { SshService } from './ssh.service.ts';

function owner(execution?: OperationExecution) {
  if (!execution?.ownerId)
    throw new AppError(ErrorCode.SshTargetRequired, 'This action requires the calling assistant conversation');
  return execution.ownerId;
}
export function createSshModule(deps: SshDeps) {
  const service = createSshService(deps);
  const terminals = service.terminals;
  return {
    service,
    operations: [
      implement(sshListServersOp, (_, execution) => service.conversations.modelServers(owner(execution))),
      implement(sshExecOp, (input, execution) =>
        service.conversations.exec(owner(execution), input, execution?.signal),
      ),
      implement(sshListFilesOp, (input, exec) => service.conversations.browse(owner(exec), input, true, exec?.signal)),
      implement(sshReadFileOp, (input, exec) => service.conversations.browse(owner(exec), input, false, exec?.signal)),
      implement(sshUploadOp, (input, exec) => service.conversations.upload(owner(exec), input, exec?.signal)),
      implement(sshDownloadOp, (input, exec) => service.conversations.download(owner(exec), input, exec?.signal)),
      implement(browseSshOp, service.personal.browse),
      implement(transferSshOp, service.personal.transfer),
      implement(cancelSshTransferOp, service.personal.stop),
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
      server.get(`${API_PREFIX}/ssh/servers/:id/transfers/output`, async (req, reply) => {
        const { id } = parseInput(listSshTerminalsOp.input, req.params);
        return reply.type('application/x-ndjson').header('Cache-Control', 'no-store').send(service.personal.output(id));
      });
      server.get(`${API_PREFIX}/ssh/conversations/:conversationId/servers/:serverId/output`, async (req, reply) => {
        const output = service.conversations.output(parseInput(sshRefSchema, req.params));
        return reply.type('application/x-ndjson').header('Cache-Control', 'no-store').send(output);
      });
      server.get(`${API_PREFIX}/ssh/servers/:id/terminals/:terminalId/output`, async (req, reply) => {
        const output = terminals.output(parseInput(terminalRefSchema, req.params));
        return reply.type('application/octet-stream').header('Cache-Control', 'no-store').send(output);
      });
    },
  };
}
