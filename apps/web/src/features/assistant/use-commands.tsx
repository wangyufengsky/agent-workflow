import {
  type AssistantConversationDTO,
  type CommandDefinition,
  commandReferences,
  commandShell,
  DevelopmentRole,
  ErrorCode,
  listAssistantCommandsOp,
  PermissionMode,
  Platform,
  renderCommand,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { UI_PLATFORM } from '../../app/platform.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COMMAND_COPY as C } from '../../copy/commands.ts';
import { useSlashSkills } from '../skills/assistant-skill-picker.tsx';
import { useUpdateConversation } from './assistant.queries.ts';
import styles from './commands.module.css';
import { SendError } from './conversation-fork.tsx';
import { type ComposerSubmission, useAsk, useDraftPermission, useDraftPreference } from './use-ask.ts';

export type CommandAction = keyof typeof C.actions;
const actions = Object.keys(C.actions) as CommandAction[];

export function useCommands(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (s: string) => void,
  skillIds: string[],
  setSkillIds: (ids: string[]) => void,
  enabled: boolean,
  c: AssistantConversationDTO | undefined,
  projectId: string | null,
  onAction: (action: CommandAction) => void,
  submission: ComposerSubmission,
  pickFile: () => void,
  onEnterDevelopment?: () => void,
) {
  const [choice, pick] = useState<{
    command: CommandDefinition;
    args: string;
    template?: boolean;
    owner: string | undefined;
  }>();
  const send = useAsk(c, projectId, enabled);
  const switchAgent = useUpdateConversation();
  const [preference] = useDraftPreference(projectId);
  const [permission] = useDraftPermission(projectId);
  const custom = useQuery({
    queryKey: [
      'assistant',
      'commands',
      c?.id,
      projectId,
      c?.workspace?.id,
      c?.workspace?.trusted,
      c?.workspace?.status,
      c?.agent?.id,
      c?.modelPreference?.model,
    ],
    enabled: enabled && text.trimStart().startsWith('/'),
    staleTime: 15_000,
    queryFn: () => callOperation(listAssistantCommandsOp, c ? { id: c.id } : projectId ? { projectId } : {}),
  });
  const items = [
    ...actions.map((name) => ({
      id: 'builtin:' + name,
      name,
      title: '/' + name,
      description: C.actions[name],
      group: C.builtin,
      run() {
        onAction(name);
        return true;
      },
    })),
    ...(custom.data?.items ?? []).map((cmd) => ({
      id: cmd.id,
      name: cmd.name,
      title: '/' + cmd.name,
      description: [cmd.native ? undefined : C.local, cmd.description, cmd.hints.join(' '), cmd.path]
        .filter(Boolean)
        .join(' · '),
      group: C[cmd.source],
      run(remaining: string, quick = false) {
        const args = remaining.trimStart();
        send.reset();
        if (quick) {
          const rendered = renderCommand(cmd.template, args);
          const readonly = c?.agent?.role === DevelopmentRole.Plan || c?.agent?.role === DevelopmentRole.Readonly;
          const safeQuick =
            commandShell(rendered).length === 0 &&
            !cmd.changesRole &&
            !cmd.modelUnavailable &&
            !cmd.model &&
            !readonly &&
            commandReferences(rendered).every((path) => /^\w+$/u.test(path)) &&
            rendered.trim().length > 0 &&
            !c?.busy &&
            !submission.attachmentsBlocked;
          if (safeQuick) {
            send.ask(('/' + cmd.name + ' ' + args).trim(), {
              ...submission,
              command: { id: cmd.id, arguments: args, mode: cmd.native ? 'native' : 'template' },
              onAccepted: (newId) => {
                submission.onAccepted(newId);
                input.current?.focus();
              },
            });
            return false;
          }
        }
        pick({ command: cmd, args, owner: c?.id });
        return false;
      },
    })),
  ];
  const slash = useSlashSkills(
    input,
    text,
    setText,
    skillIds,
    setSkillIds,
    enabled,
    projectId,
    {
      items,
      error: custom.error,
      pending: custom.isPending,
      failure: custom.data?.failed.map((item) => (item === 'local' ? C.localFailed : C[item])).join(' '),
      refresh: () => {
        void custom.refetch();
      },
      refreshing: custom.isFetching,
    },
    c,
  );
  if (!choice || choice.owner !== c?.id)
    return {
      ...slash,
      panel: (
        <>
          {slash.panel}
          {send.error && <SendError error={send.error} conversation={c} />}
        </>
      ),
    };
  const { command, args } = choice;
  const rendered = renderCommand(command.template, args);
  const shell = commandShell(rendered);
  const readonly = c?.agent?.role === DevelopmentRole.Plan || c?.agent?.role === DevelopmentRole.Readonly;
  const blocked = shell.length > 0 && readonly;
  const paths = commandReferences(rendered).filter((path) => !/^\w+$/u.test(path));
  const reference =
    send.error instanceof ApiError && send.error.code === ErrorCode.AssistantCommandDenied
      ? send.error.details?.reference
      : undefined;
  const reason = command.changesRole
    ? C.changesRole
    : readonly
      ? C.readonly
      : command.modelUnavailable && command.model
        ? C.missingModel(command.model)
        : shell.length
          ? C.needsApproval
          : undefined;
  const canRun = command.native && !reason;
  const native = canRun && !choice.template;
  const disabled =
    blocked ||
    (native && typeof reference === 'string') ||
    !!c?.busy ||
    submission.attachmentsBlocked ||
    !rendered.trim();
  const current =
    (c ? (c.modelPreference?.model ?? c.agent?.modelPreference?.model) : preference?.model) ??
    custom.data?.model ??
    C.modelDefault;
  const model = native && command.model ? command.model : current;
  const mode = c?.permissionMode ?? permission;
  const confirm = shell.length > 0 && mode !== PermissionMode.Full;
  const close = () => {
    pick(undefined);
    input.current?.focus();
  };
  const switchToBuild = () => {
    if (c?.workspace && !c.delegationParentId) switchAgent.mutate({ id: c.id, agentId: DevelopmentRole.Build });
  };
  const enterDevelopment = () => {
    close();
    onEnterDevelopment?.();
  };
  function run() {
    send.ask(('/' + command.name + ' ' + args).trim(), {
      ...submission,
      onAccepted(newId) {
        submission.onAccepted(newId);
        close();
      },
      command: {
        id: command.id,
        arguments: args,
        mode: native ? 'native' : 'template',
        ...(confirm ? { confirmedShell: true } : {}),
      },
    });
  }
  return {
    ...slash,
    panel: (
      <>
        {slash.panel}
        <Dialog
          open
          title={C.preview(command.name)}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus();
          }}
          onOpenChange={(open) => {
            if (!open && !send.isPending) close();
          }}
          footer={
            <>
              <Button disabled={send.isPending} onClick={close}>
                {C.cancel}
              </Button>
              <Button variant="primary" pending={send.isPending} disabled={disabled} onClick={run}>
                {confirm ? C.approve : C.run}
              </Button>
            </>
          }
        >
          <div className={styles.form}>
            <div>
              <small>{[C[command.source], command.path].filter(Boolean).join(' · ')}</small>
              {command.description && <p>{command.description}</p>}
            </div>
            <label>
              {C.arguments} {command.hints.join(' ')}
              <textarea
                className="input"
                rows={2}
                placeholder={C.placeholder}
                readOnly={send.isPending}
                value={args}
                onChange={(e) => {
                  send.reset();
                  pick({ ...choice, args: e.target.value });
                }}
                onKeyDown={(e) => {
                  const mod = UI_PLATFORM === Platform.Darwin ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
                  if (e.key === 'Enter' && mod && !e.shiftKey && !e.altKey && !disabled && !send.isPending) {
                    e.preventDefault();
                    run();
                  }
                }}
              />
            </label>

            {command.native ? (
              <fieldset className="seg" disabled={send.isPending}>
                <legend className="sr">{C.mode}</legend>
                <button
                  type="button"
                  aria-pressed={!!native}
                  disabled={!canRun || typeof reference === 'string'}
                  onClick={() => pick({ ...choice, template: false })}
                >
                  {C.native}
                </button>
                <button
                  type="button"
                  aria-pressed={!native}
                  onClick={() => {
                    send.reset();
                    pick({ ...choice, template: true });
                  }}
                >
                  {C.template}
                </button>
              </fieldset>
            ) : (
              <strong>{C.template}</strong>
            )}
            {reason && <p className="hint">{reason}</p>}
            <div>
              <p>
                {[c?.agent?.name ?? C.general, model, native && command.model && C.once].filter(Boolean).join(' · ')}
              </p>
              <div className={styles.directory}>
                <small>{C.location}</small>
                <small>{c?.workspace?.directory ?? (c ? custom.data?.directory : undefined) ?? C.directory}</small>
              </div>
            </div>
            <p className="hint">{native ? C.hook : C.templateHint}</p>
            <div>
              <strong>{C.rendered}</strong>
              <pre className={styles.preview}>{rendered}</pre>
            </div>
            {(paths.length > 0 || typeof reference === 'string') && (
              <>
                {typeof reference === 'string' && <p role="alert">{C.referenceError(reference)}</p>}
                <div className={styles.files}>
                  {paths.length > 0 && (
                    <small>
                      {C.references} · {paths.map((p) => '@' + p).join(' · ')}
                    </small>
                  )}
                  <Button
                    size="sm"
                    disabled={send.isPending}
                    onClick={() => {
                      send.reset();
                      if (typeof reference === 'string') pick({ ...choice, template: true });
                      pickFile();
                    }}
                  >
                    {typeof reference === 'string' ? C.templateAttachment : C.addFile}
                  </Button>
                  {submission.attachmentIds.length > 0 && <small>{C.attached(submission.attachmentIds.length)}</small>}
                </div>
              </>
            )}
            {shell.length > 0 && (
              <>
                <strong>{C.shell}</strong>
                <pre className={styles.preview}>{shell.map((part) => part.script).join('\n')}</pre>
                {mode === PermissionMode.Full && <p>{C.full}</p>}
              </>
            )}
            {blocked && (
              <div className={styles.files}>
                <p role="alert">{C.blocked}</p>
                {c?.workspace && !c.delegationParentId ? (
                  <Button size="sm" pending={switchAgent.isPending} disabled={send.isPending} onClick={switchToBuild}>
                    {C.switchToBuild}
                  </Button>
                ) : (
                  onEnterDevelopment && (
                    <Button size="sm" disabled={send.isPending} onClick={enterDevelopment}>
                      {C.enterDevelopment}
                    </Button>
                  )
                )}
              </div>
            )}
            {!c?.workspace && shell.length > 0 && !blocked && onEnterDevelopment && (
              <div className={styles.files}>
                <Button size="sm" disabled={send.isPending} onClick={enterDevelopment}>
                  {C.enterDevelopment}
                </Button>
              </div>
            )}
            {submission.attachmentsBlocked && <p role="status">{ATTACHMENTS_COPY.notReady}</p>}
            {c?.busy && <p role="alert">{C.busy}</p>}
            {send.error && typeof reference !== 'string' && <SendError error={send.error} conversation={c} />}
          </div>
        </Dialog>
      </>
    ),
  };
}
