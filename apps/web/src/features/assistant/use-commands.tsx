import {
  type AssistantConversationDTO,
  type CommandDefinition,
  commandShell,
  DevelopmentRole,
  listAssistantCommandsOp,
  PermissionMode,
  renderCommand,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COMMAND_COPY as C } from '../../copy/commands.ts';
import { useSlashSkills } from '../skills/assistant-skill-picker.tsx';
import styles from './commands.module.css';
import { SendError } from './conversation-fork.tsx';
import { type ComposerSubmission, useAsk, useDraftPermission } from './use-ask.ts';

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
) {
  const [choice, pick] = useState<{ command: CommandDefinition; args: string; owner: string | undefined }>();
  const send = useAsk(c, projectId, enabled);
  const [permission] = useDraftPermission(projectId);
  const custom = useQuery({
    queryKey: ['assistant', 'commands', c?.id, c?.workspace?.trusted],
    enabled: enabled && text.trimStart().startsWith('/'),
    queryFn: async () => (await callOperation(listAssistantCommandsOp, c ? { id: c.id } : {})).items,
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
    ...(custom.data ?? []).map((cmd) => ({
      id: cmd.id,
      name: cmd.name,
      title: '/' + cmd.name,
      description: [cmd.description, cmd.hints.join(' '), cmd.path].filter(Boolean).join(' · '),
      group: C[cmd.source],
      run(remaining: string) {
        pick({ command: cmd, args: remaining.trimStart(), owner: c?.id });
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
    },
    c?.agent,
  );
  if (!choice || choice.owner !== c?.id) return slash;
  const { command, args } = choice;
  const rendered = renderCommand(command.template, args);
  const shell = commandShell(rendered);
  const blocked =
    shell.length > 0 && (c?.agent?.role === DevelopmentRole.Plan || c?.agent?.role === DevelopmentRole.Readonly);
  const mode = c?.permissionMode ?? permission;
  const confirm = shell.length > 0 && mode !== PermissionMode.Full;
  const close = () => {
    pick(undefined);
    input.current?.focus();
  };
  function run() {
    send.ask(('/' + command.name + ' ' + args).trim(), {
      ...submission,
      onAccepted(newId) {
        submission.onAccepted(newId);
        close();
      },
      command: { id: command.id, arguments: args, ...(confirm ? { confirmedShell: true } : {}) },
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
          onOpenChange={(open) => {
            if (!open && !send.isPending) close();
          }}
          footer={
            <>
              <Button disabled={send.isPending} onClick={close}>
                {C.cancel}
              </Button>
              <Button
                variant="primary"
                pending={send.isPending}
                disabled={blocked || c?.busy || submission.attachmentsBlocked || !rendered.trim()}
                onClick={run}
              >
                {confirm ? C.approve : C.run}
              </Button>
            </>
          }
        >
          <small>
            {C[command.source]} · {command.path}
          </small>
          <p>{command.description}</p>
          <label>
            {C.arguments} {command.hints.join(' ')}
            <textarea
              className="input"
              rows={2}
              placeholder={C.placeholder}
              readOnly={send.isPending}
              value={args}
              onChange={(e) => pick({ ...choice, args: e.target.value })}
            />
          </label>
          <strong>{C.rendered}</strong>
          <pre className={styles.preview}>{rendered}</pre>
          <p>
            {c?.agent?.name ?? C.general} ·{' '}
            {c?.modelPreference?.model ?? c?.agent?.modelPreference?.model ?? C.modelDefault}
          </p>
          <small>{c?.workspace?.directory ?? C.directory}</small>
          <p>{C.impact}</p>
          {shell.length > 0 && (
            <>
              <strong>{C.shell}</strong>
              <pre className={styles.preview}>{shell.map((part) => part.script).join('\n')}</pre>
              {mode === PermissionMode.Full && <p>{C.full}</p>}
            </>
          )}
          {blocked && <p role="alert">{C.blocked}</p>}
          {submission.attachmentsBlocked && <p role="status">{ATTACHMENTS_COPY.notReady}</p>}
          {c?.busy && <p role="alert">{C.busy}</p>}
          {send.error && <SendError error={send.error} conversation={c} />}
        </Dialog>
      </>
    ),
  };
}
