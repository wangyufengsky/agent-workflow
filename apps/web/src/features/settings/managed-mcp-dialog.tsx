import {
  createManagedMcpServerOp,
  ExternalMcpTransport,
  type ManagedMcpServerDTO,
  updateManagedMcpServerOp,
} from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_SETTINGS_COPY as C } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import styles from './external-mcp.module.css';

function splitSingleLineCommand(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        const next = line[i + 1] ?? '';
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function formatManagedMcpCommand(command: readonly string[] | null | undefined): string {
  if (!command || command.length === 0) return '';
  if (command.length === 1) {
    const [only] = command;
    if (!only) return '';
    return /[\s"'\\]/u.test(only) ? `"${only.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"` : only;
  }
  if (command.some((part) => /[\s"'\\]/u.test(part))) return command.join('\n');
  return command.join(' ');
}

export function parseManagedMcpCommand(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  if (lines.length > 1) return lines;
  return splitSingleLineCommand(lines[0] ?? '');
}

function parseKeyValues(raw: string, separator: '=' | ':'): Record<string, string> | undefined {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const line of lines) {
    const idx = line.indexOf(separator);
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key.length > 0) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function ManagedMcpDialog({
  server,
  onClose,
  onSaved,
}: {
  server: ManagedMcpServerDTO | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(server?.name ?? '');
  const [transport, setTransport] = useState<ExternalMcpTransport>(server?.transport ?? ExternalMcpTransport.Local);
  const [commandText, setCommandText] = useState(formatManagedMcpCommand(server?.command));
  const [cwd, setCwd] = useState(server?.cwd ?? '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [envText, setEnvText] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [timeoutText, setTimeoutText] = useState(server?.timeoutMs ? String(server.timeoutMs) : '');
  const [enabled, setEnabled] = useState(server?.enabled ?? true);

  const save = useMutation({
    mutationFn: async () => {
      const timeoutMs = timeoutText.trim() === '' ? null : Number(timeoutText.trim());
      const env = parseKeyValues(envText, '=');
      const headers = parseKeyValues(headersText, ':');
      if (server === null) {
        return callOperation(createManagedMcpServerOp, {
          name: name.trim(),
          transport,
          ...(transport === ExternalMcpTransport.Local
            ? {
                command: parseManagedMcpCommand(commandText),
                ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
                ...(env ? { env } : {}),
              }
            : {
                url: url.trim(),
                ...(headers ? { headers } : {}),
              }),
          ...(timeoutMs !== null && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          enabled,
        });
      }
      return callOperation(updateManagedMcpServerOp, {
        id: server.id,
        name: name.trim(),
        transport,
        ...(transport === ExternalMcpTransport.Local
          ? {
              command: parseManagedMcpCommand(commandText),
              cwd: cwd.trim() || null,
              url: null,
              ...(env !== undefined ? { env } : {}),
            }
          : {
              url: url.trim(),
              command: null,
              cwd: null,
              ...(headers !== undefined ? { headers } : {}),
            }),
        timeoutMs: timeoutMs !== null && Number.isFinite(timeoutMs) ? timeoutMs : null,
        enabled,
      });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.managedMcpServers });
      onSaved();
    },
  });

  const canSubmit =
    name.trim().length > 0 &&
    (transport === ExternalMcpTransport.Local ? parseManagedMcpCommand(commandText).length > 0 : url.trim().length > 0);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSubmit && !save.isPending) save.mutate();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={server === null ? C.managedMcpAdd : C.managedMcpEdit}
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            {COMMON_COPY.cancel}
          </Button>
          <Button
            type="submit"
            form="managed-mcp-form"
            variant="primary"
            disabled={!canSubmit || save.isPending}
            pending={save.isPending}
          >
            {COMMON_COPY.save}
          </Button>
        </>
      }
    >
      <form id="managed-mcp-form" className={`col ${styles.dialogForm}`} onSubmit={submit}>
        <label className="field">
          <span className="label">{C.managedMcpName}</span>
          <input
            className="input mono"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="internal-jira"
            required
          />
          <span className="hint">{C.managedMcpNameHint}</span>
        </label>
        <label className="field">
          <span className="label">{C.managedMcpTransport}</span>
          <select
            className="input"
            value={transport}
            onChange={(event) =>
              setTransport(
                event.target.value === ExternalMcpTransport.Remote
                  ? ExternalMcpTransport.Remote
                  : ExternalMcpTransport.Local,
              )
            }
          >
            <option value={ExternalMcpTransport.Local}>{C.managedMcpTransportLocal}</option>
            <option value={ExternalMcpTransport.Remote}>{C.managedMcpTransportRemote}</option>
          </select>
        </label>
        {transport === ExternalMcpTransport.Local ? (
          <>
            <label className="field">
              <span className="label">{C.managedMcpCommand}</span>
              <textarea
                className={`input ${styles.textarea}`}
                value={commandText}
                onChange={(event) => setCommandText(event.target.value)}
                placeholder={C.managedMcpCommandPlaceholder}
                required
              />
            </label>
            <label className="field">
              <span className="label">{C.managedMcpCwd}</span>
              <input
                className="input mono"
                value={cwd}
                onChange={(event) => setCwd(event.target.value)}
                placeholder="/path/to/workspace"
              />
            </label>
            <label className="field">
              <span className="label">{C.managedMcpEnv}</span>
              <textarea
                className={`input ${styles.textarea}`}
                value={envText}
                onChange={(event) => setEnvText(event.target.value)}
                placeholder="API_TOKEN=..."
              />
              {server?.hasEnvSecrets && <span className="hint">{C.managedMcpSecretsKept(server.envKeys)}</span>}
            </label>
          </>
        ) : (
          <>
            <label className="field">
              <span className="label">{C.managedMcpUrl}</span>
              <input
                className="input mono"
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder={C.managedMcpUrlPlaceholder}
                required
              />
            </label>
            <label className="field">
              <span className="label">{C.managedMcpHeaders}</span>
              <textarea
                className={`input ${styles.textarea}`}
                value={headersText}
                onChange={(event) => setHeadersText(event.target.value)}
                placeholder="Authorization: Bearer ..."
              />
              {server?.hasHeaderSecrets && <span className="hint">{C.managedMcpSecretsKept(server.headerKeys)}</span>}
            </label>
          </>
        )}
        <label className="field">
          <span className="label">{C.managedMcpTimeout}</span>
          <input
            className="input"
            type="number"
            min={1000}
            max={300000}
            value={timeoutText}
            onChange={(event) => setTimeoutText(event.target.value)}
            placeholder="15000"
          />
        </label>
        <label className="row">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{C.managedMcpEnabled}</span>
        </label>
        {save.isError && <ErrorState error={save.error} />}
      </form>
    </Dialog>
  );
}
