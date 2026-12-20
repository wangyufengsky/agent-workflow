import { randomUUID } from 'node:crypto';
import {
  AppError,
  type CreateManagedMcpServerInput,
  CredentialKind,
  ErrorCode,
  ExternalMcpTransport,
  type ManagedMcpServerDTO,
  type ManagedMcpToolDTO,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  type TestManagedMcpServerResponse,
  type UpdateManagedMcpServerInput,
} from '@aw/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import type { CredentialsService } from '../credentials/index.ts';
import { managedMcpServersTable as servers } from './mcp-servers.table.ts';

const RESERVED_NAMES = new Set<string>([MCP_SERVER_NAME, MCP_ASSISTANT_SERVER_NAME]);
const DEFAULT_TEST_TIMEOUT_MS = 15_000;

const stringArraySchema = z.array(z.string());
const secretMapSchema = z.record(z.string(), z.string());

export type ManagedOpencodeMcpEntry =
  | {
      type: 'local';
      command: string[];
      cwd?: string;
      environment?: Record<string, string>;
      timeout?: number;
      enabled: true;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, string>;
      timeout?: number;
      enabled: true;
    };

type ServerRow = typeof servers.$inferSelect;

function parseStringArray(raw: string | null): string[] | null {
  if (raw === null) return null;
  return stringArraySchema.parse(JSON.parse(raw));
}

function toDto(row: ServerRow): ManagedMcpServerDTO {
  const envKeys = stringArraySchema.parse(JSON.parse(row.envKeys));
  const headerKeys = stringArraySchema.parse(JSON.parse(row.headerKeys));
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    command: parseStringArray(row.command),
    cwd: row.cwd,
    url: row.url,
    envKeys,
    hasEnvSecrets: row.envCredentialId !== null && envKeys.length > 0,
    headerKeys,
    hasHeaderSecrets: row.headerCredentialId !== null && headerKeys.length > 0,
    timeoutMs: row.timeoutMs,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function assertNameAllowed(name: string): void {
  if (RESERVED_NAMES.has(name)) {
    throw new AppError(ErrorCode.McpServerNameReserved, `MCP server name "${name}" is reserved`, { name });
  }
}

function redactMessage(message: string, secrets: readonly string[]): string {
  return secrets.filter(Boolean).reduce((acc, value) => acc.replaceAll(value, '[redacted]'), message);
}

export type McpServersServiceDeps = {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  credentials: CredentialsService;
  env: NodeJS.ProcessEnv;
  log: Logger;
};

export function createMcpServersService({ db, unit, clock, credentials, env, log }: McpServersServiceDeps) {
  function mustFindRow(id: string): ServerRow {
    const row = db.select().from(servers).where(eq(servers.id, id)).get();
    if (row === undefined) {
      throw new AppError(ErrorCode.McpServerNotFound, `Managed MCP server ${id} not found`, { id });
    }
    return row;
  }

  function assertNameUnique(name: string, excludeId?: string): void {
    const existing = db.select({ id: servers.id }).from(servers).where(eq(servers.name, name)).get();
    if (existing !== undefined && existing.id !== excludeId) {
      throw new AppError(ErrorCode.McpServerAlreadyExists, `Managed MCP server "${name}" already exists`, { name });
    }
  }

  async function revealMap(credentialId: string | null): Promise<Record<string, string> | undefined> {
    if (credentialId === null) return undefined;
    const raw = await credentials.reveal(credentialId);
    const parsed = secretMapSchema.parse(JSON.parse(raw));
    return Object.keys(parsed).length > 0 ? parsed : undefined;
  }

  async function prepareSecretMap(map: Record<string, string> | undefined) {
    if (map === undefined) return { kind: 'keep' as const };
    const keys = Object.keys(map).filter((k) => k.trim().length > 0);
    if (keys.length === 0) return { kind: 'clear' as const };
    const clean = Object.fromEntries(keys.map((k) => [k.trim(), map[k] ?? '']));
    const prepared = await credentials.prepare(CredentialKind.ExternalMcpSecret, JSON.stringify(clean));
    return { kind: 'replace' as const, keys: Object.keys(clean), prepared };
  }

  return {
    list(): ManagedMcpServerDTO[] {
      return db.select().from(servers).orderBy(desc(servers.updatedAt), desc(servers.id)).all().map(toDto);
    },

    async create(input: CreateManagedMcpServerInput): Promise<ManagedMcpServerDTO> {
      assertNameAllowed(input.name);
      assertNameUnique(input.name);
      const envSecret = await prepareSecretMap(input.env);
      const headerSecret = await prepareSecretMap(input.headers);
      const now = clock.now();
      const row: ServerRow = {
        id: randomUUID(),
        name: input.name,
        transport: input.transport,
        command: input.transport === ExternalMcpTransport.Local ? JSON.stringify(input.command ?? []) : null,
        cwd: input.transport === ExternalMcpTransport.Local ? (input.cwd ?? null) : null,
        url: input.transport === ExternalMcpTransport.Remote ? (input.url ?? null) : null,
        envKeys: JSON.stringify(envSecret.kind === 'replace' ? envSecret.keys : []),
        envCredentialId: envSecret.kind === 'replace' ? envSecret.prepared.id : null,
        headerKeys: JSON.stringify(headerSecret.kind === 'replace' ? headerSecret.keys : []),
        headerCredentialId: headerSecret.kind === 'replace' ? headerSecret.prepared.id : null,
        timeoutMs: input.timeoutMs ?? null,
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      };
      return unit.transact(() => {
        if (envSecret.kind === 'replace') envSecret.prepared.save(db);
        if (headerSecret.kind === 'replace') headerSecret.prepared.save(db);
        db.insert(servers).values(row).run();
        return toDto(row);
      });
    },

    async update(input: UpdateManagedMcpServerInput): Promise<ManagedMcpServerDTO> {
      const current = mustFindRow(input.id);
      const nextName = input.name ?? current.name;
      assertNameAllowed(nextName);
      assertNameUnique(nextName, current.id);

      const nextTransport = input.transport ?? current.transport;
      const currentCommand = parseStringArray(current.command);
      const nextCommand =
        nextTransport === ExternalMcpTransport.Local
          ? input.command === undefined
            ? currentCommand
            : input.command
          : null;
      const nextCwd =
        nextTransport === ExternalMcpTransport.Local ? (input.cwd === undefined ? current.cwd : input.cwd) : null;
      const nextUrl =
        nextTransport === ExternalMcpTransport.Remote ? (input.url === undefined ? current.url : input.url) : null;

      if (nextTransport === ExternalMcpTransport.Local && (!nextCommand || nextCommand.length === 0)) {
        throw new AppError(ErrorCode.ValidationFailed, 'Local MCP server requires a command');
      }
      if (nextTransport === ExternalMcpTransport.Remote && !nextUrl) {
        throw new AppError(ErrorCode.ValidationFailed, 'Remote MCP server requires a URL');
      }

      const envSecret = await prepareSecretMap(input.env);
      const headerSecret = await prepareSecretMap(input.headers);
      const oldToRemove: string[] = [];

      let nextEnvKeys = current.envKeys;
      let nextEnvCredId = current.envCredentialId;
      if (envSecret.kind === 'clear') {
        if (current.envCredentialId !== null) oldToRemove.push(current.envCredentialId);
        nextEnvKeys = '[]';
        nextEnvCredId = null;
      } else if (envSecret.kind === 'replace') {
        if (current.envCredentialId !== null) oldToRemove.push(current.envCredentialId);
        nextEnvKeys = JSON.stringify(envSecret.keys);
        nextEnvCredId = envSecret.prepared.id;
      }

      let nextHeaderKeys = current.headerKeys;
      let nextHeaderCredId = current.headerCredentialId;
      if (headerSecret.kind === 'clear') {
        if (current.headerCredentialId !== null) oldToRemove.push(current.headerCredentialId);
        nextHeaderKeys = '[]';
        nextHeaderCredId = null;
      } else if (headerSecret.kind === 'replace') {
        if (current.headerCredentialId !== null) oldToRemove.push(current.headerCredentialId);
        nextHeaderKeys = JSON.stringify(headerSecret.keys);
        nextHeaderCredId = headerSecret.prepared.id;
      }

      return unit.transact(() => {
        if (envSecret.kind === 'replace') envSecret.prepared.save(db);
        if (headerSecret.kind === 'replace') headerSecret.prepared.save(db);
        const updated = db
          .update(servers)
          .set({
            name: nextName,
            transport: nextTransport,
            command: nextCommand === null ? null : JSON.stringify(nextCommand),
            cwd: nextCwd,
            url: nextUrl,
            envKeys: nextEnvKeys,
            envCredentialId: nextEnvCredId,
            headerKeys: nextHeaderKeys,
            headerCredentialId: nextHeaderCredId,
            timeoutMs: input.timeoutMs === undefined ? current.timeoutMs : input.timeoutMs,
            enabled: input.enabled ?? current.enabled,
            updatedAt: clock.now(),
          })
          .where(eq(servers.id, current.id))
          .returning()
          .get();
        for (const credId of oldToRemove) credentials.remove(credId, db);
        if (updated === undefined) {
          throw new AppError(ErrorCode.McpServerNotFound, `Managed MCP server ${current.id} not found`, {
            id: current.id,
          });
        }
        return toDto(updated);
      });
    },

    remove(id: string): void {
      unit.transact(() => {
        const current = mustFindRow(id);
        db.delete(servers).where(eq(servers.id, id)).run();
        if (current.envCredentialId !== null) credentials.remove(current.envCredentialId, db);
        if (current.headerCredentialId !== null) credentials.remove(current.headerCredentialId, db);
      });
    },

    async test(id: string): Promise<TestManagedMcpServerResponse> {
      const row = mustFindRow(id);
      const envSecrets = await revealMap(row.envCredentialId);
      const headerSecrets = await revealMap(row.headerCredentialId);
      const sensitiveValues = [...Object.values(envSecrets ?? {}), ...Object.values(headerSecrets ?? {})];

      const client = new Client({ name: 'agent-workflow-mcp-test', version: '1.0.0' });
      const timeout = row.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
      const started = clock.now();
      let transport: Omit<Transport, 'sessionId'>;
      if (row.transport === ExternalMcpTransport.Local) {
        const command = parseStringArray(row.command) ?? [];
        const [file, ...args] = command;
        if (!file) {
          throw new AppError(ErrorCode.McpServerConnectFailed, 'Local MCP server command is empty');
        }
        const merged: Record<string, string> = {};
        for (const [k, v] of Object.entries(toolEnvironment({ ...env, ...envSecrets }))) {
          if (v !== undefined) merged[k] = v;
        }
        transport = new StdioClientTransport({
          command: file,
          args,
          ...(row.cwd !== null ? { cwd: row.cwd } : {}),
          env: merged,
          stderr: 'ignore',
        });
      } else {
        if (!row.url) {
          throw new AppError(ErrorCode.McpServerConnectFailed, 'Remote MCP server URL is empty');
        }
        transport = new StreamableHTTPClientTransport(new URL(row.url), {
          requestInit: headerSecrets ? { headers: headerSecrets } : {},
        });
      }

      try {
        await client.connect(transport, { timeout });
        const tools: ManagedMcpToolDTO[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, { timeout });
          for (const tool of page.tools) {
            tools.push({ name: tool.name, description: tool.description ?? null });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return { ok: true, tools, latencyMs: Math.max(0, clock.now() - started) };
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const safeMessage = redactMessage(rawMessage, sensitiveValues);
        throw new AppError(ErrorCode.McpServerConnectFailed, safeMessage, {
          name: row.name,
          reason: safeMessage,
        });
      } finally {
        await client.close().catch(() => undefined);
      }
    },

    /** Builds enabled server entries for injection into `OPENCODE_CONFIG_CONTENT` (never touching user config files). */
    async opencodeEntries(): Promise<Record<string, ManagedOpencodeMcpEntry>> {
      const enabledRows = db.select().from(servers).where(eq(servers.enabled, true)).all();
      const entries: Record<string, ManagedOpencodeMcpEntry> = {};
      for (const row of enabledRows) {
        if (RESERVED_NAMES.has(row.name)) continue;
        try {
          if (row.transport === ExternalMcpTransport.Local) {
            const command = parseStringArray(row.command);
            if (!command || command.length === 0) continue;
            const environment = await revealMap(row.envCredentialId);
            entries[row.name] = {
              type: 'local',
              command,
              ...(row.cwd !== null ? { cwd: row.cwd } : {}),
              ...(environment !== undefined ? { environment } : {}),
              ...(row.timeoutMs !== null ? { timeout: row.timeoutMs } : {}),
              enabled: true,
            };
          } else if (row.url !== null) {
            const headers = await revealMap(row.headerCredentialId);
            entries[row.name] = {
              type: 'remote',
              url: row.url,
              ...(headers !== undefined ? { headers } : {}),
              ...(row.timeoutMs !== null ? { timeout: row.timeoutMs } : {}),
              enabled: true,
            };
          }
        } catch (err) {
          if (
            err instanceof AppError &&
            (err.code === ErrorCode.CredentialLocked ||
              err.code === ErrorCode.CredentialUnavailable ||
              err.code === ErrorCode.CredentialLost)
          ) {
            log.warn({ name: row.name, code: err.code }, 'skipping managed mcp server while credentials unavailable');
            continue;
          }
          throw err;
        }
      }
      return entries;
    },
  };
}

export type McpServersService = ReturnType<typeof createMcpServersService>;
