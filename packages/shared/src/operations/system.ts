import { z } from 'zod';
import { RUNTIME_LOG_TAIL_DEFAULT, RUNTIME_LOG_TAIL_MAX } from '../constants/limits.ts';
import {
  cleanStorageRequestSchema,
  cleanStorageResponseSchema,
  environmentSchema,
  healthSchema,
  mcpToolInfoSchema,
  modelSlotsSchema,
  opencodeConnectionInfoSchema,
  opencodeConnectionInputSchema,
  runtimeLogsSchema,
  runtimeSchema,
  storageSchema,
} from '../contracts/api/system.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

export const getHealthOp = defineOperationContract({
  id: 'system.health',
  title: 'op.system.health',
  description: 'Backend liveness and version',
  input: z.object({}),
  output: healthSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/health' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});

export const getEnvironmentOp = defineOperationContract({
  id: 'system.environment',
  title: 'op.system.environment',
  description: 'Whether git, opencode and a model are available',
  input: z.object({}),
  output: environmentSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/environment' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const recheckEnvironmentOp = defineOperationContract({
  id: 'system.recheckEnvironment',
  title: 'op.system.recheckEnvironment',
  description: 'Detect git and opencode again, e.g. after installing opencode; a newly usable opencode is started',
  input: z.object({}),
  output: environmentSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/system/environment/recheck' },
  expose: { palette: true, assistant: true },
  credentialFields: [],
});

export const getOpencodeConnectionOp = defineOperationContract({
  id: 'system.getOpencodeConnection',
  title: 'op.system.getOpencodeConnection',
  description: 'Read local OpenCode connection settings without the password',
  input: z.object({}),
  output: opencodeConnectionInfoSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/opencode-connection' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});

export const setOpencodeConnectionOp = defineOperationContract({
  id: 'system.setOpencodeConnection',
  title: 'op.system.setOpencodeConnection',
  description: 'Save the local OpenCode connection and reconnect if its target changed',
  input: opencodeConnectionInputSchema,
  output: opencodeConnectionInfoSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/system/opencode-connection' },
  expose: { palette: false, assistant: false },
  credentialFields: ['password'],
});

export const getRuntimeOp = defineOperationContract({
  id: 'system.runtime',
  title: 'op.system.runtime',
  description: 'State of the OpenCode connection',
  input: z.object({}),
  output: runtimeSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/runtime' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const getModelSlotsOp = defineOperationContract({
  id: 'system.modelSlots',
  title: 'op.system.modelSlots',
  description: 'Sessions using the model now, the shared limit and the requests waiting for a slot',
  input: z.object({}),
  output: modelSlotsSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/model-slots' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const restartRuntimeOp = defineOperationContract({
  id: 'system.restartRuntime',
  title: 'op.system.restartRuntime',
  description: 'Reconnect to OpenCode or restart the managed server, interrupting running AW turns',
  input: z.object({}),
  output: runtimeSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/system/runtime/restart' },
  expose: { palette: true, assistant: true },
  credentialFields: [],
});

export const getRuntimeLogsOp = defineOperationContract({
  id: 'system.runtimeLogs',
  title: 'op.system.runtimeLogs',
  description: 'The last lines of the hosted opencode log',
  input: z.object({ tail: z.coerce.number().int().min(1).max(RUNTIME_LOG_TAIL_MAX).default(RUNTIME_LOG_TAIL_DEFAULT) }),
  output: runtimeLogsSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/runtime/logs' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const listMcpToolsOp = defineOperationContract({
  id: 'system.mcpTools',
  title: 'op.system.mcpTools',
  description: 'Tools of the execution MCP that AI sessions use: name, description, input schema and attempt kinds',
  input: z.object({}),
  output: z.object({ items: z.array(mcpToolInfoSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/mcp/tools' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const getStorageOp = defineOperationContract({
  id: 'system.storage',
  title: 'op.system.storage',
  description:
    'Disk space of the data directory (database, logs, session records, assistant, attachments) and task worktrees, and what cleanup would free',
  input: z.object({}),
  output: storageSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/system/storage' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});

export const cleanStorageOp = defineOperationContract({
  id: 'system.cleanStorage',
  title: 'op.system.cleanStorage',
  description:
    'Delete old log files, or the session records and screenshots of tasks that ended long ago (their replay is gone afterwards); tasks, results and branches stay',
  input: cleanStorageRequestSchema,
  output: cleanStorageResponseSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: '/system/storage/clean' },
  expose: { palette: false, assistant: true },
  credentialFields: [],
});
