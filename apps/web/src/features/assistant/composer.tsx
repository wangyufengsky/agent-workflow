import type { AssistantConversationDTO } from '@aw/shared';
import { PermissionMode } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import type { FormEvent, KeyboardEvent, RefObject } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { EXCEL_COPY } from '../../copy/excel-script.ts';
import { useSkillDraft, useTextDraft } from '../../state/use-text-draft.ts';
import { useSetConversationPermission } from '../assistant/assistant.queries.ts';
import { useWorkspaceInput } from '../assistant/workspace-input.tsx';
import { AttachmentList, pasteFilesInto, useAttachmentPickers } from '../attachments/attachment-bar.tsx';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { OpencodeRecoveryBanner } from '../runtime/opencode-recovery-banner.tsx';
import { AddMenu } from './add-menu.tsx';
import styles from './assistant.module.css';
import { useAbortAssistant } from './assistant.queries.ts';
import { useBrowserShare } from './browser-surface.tsx';
import { useContextAttachments } from './context-attachments.tsx';
import { SendError } from './conversation-fork.tsx';
import { useConversationModel } from './conversation-model.tsx';
import { ConversationProjectSelect } from './conversation-project-select.tsx';
import { useComposerFiles, useComposerReferences } from './conversation-references.tsx';
import { UsageButton } from './usage-line.tsx';
import { assistantDraftId, composerSubmission, useAsk, useDraftPermission } from './use-ask.ts';
import { WorkingEnvironment } from './working-environment.tsx';

/**
 * The input at the bottom (15 §6): it grows with the text, Enter sends, and while the assistant works it can stop it.
 * Two rows only — the text and a foot with「+」, usage and send (36 §2.3).
 */
export function Composer({
  conversation,
  inputRef,
  disabled = false,
  projectId,
  onProjectChange,
}: {
  conversation: AssistantConversationDTO | undefined;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** While a new conversation is being created: what is typed now must not go to the one still shown. */
  disabled?: boolean;
  projectId: string | null;
  onProjectChange: ((id: string | null) => void) | undefined;
}) {
  const model = useConversationModel(conversation, projectId);
  const continuation = conversation?.continuation;
  const draftId = assistantDraftId(conversation, projectId);
  const [text, setText, clearText] = useTextDraft(
    `assistant:${draftId}`,
    continuation?.consumedAt === null ? (continuation.draftText ?? '') : '',
  );
  useBrowserShare(text, setText, !disabled);
  const [draftMode, setDraftMode] = useDraftPermission(projectId);
  const changeMode = useSetConversationPermission();
  const chatMode = conversation ? (conversation.permissionMode ?? PermissionMode.Ask) : draftMode;
  const [skillIds, setSkillIds, clearSkills] = useSkillDraft(draftId);
  const projects = useQuery(projectsQuery).data ?? [];
  const files = useComposerFiles(draftId);
  const boundId = conversation === undefined ? projectId : conversation.projectId;
  const pickers = useAttachmentPickers(
    files,
    !conversation?.workspace && projects.some((p) => p.id === boundId) && boundId !== null
      ? { projectId: boundId, refName: 'HEAD' }
      : undefined,
  );
  const context = useContextAttachments(files);
  const citations = useComposerReferences(inputRef, conversation, files, !disabled);
  const submission = composerSubmission(inputRef, files, skillIds, clearText, clearSkills);
  const { ask, isPending, error } = useAsk(conversation, projectId);
  const slash = useWorkspaceInput(
    inputRef,
    text,
    setText,
    skillIds,
    setSkillIds,
    true,
    conversation,
    boundId,
    submission,
    model.ref,
    pickers.pickFile,
    undefined,
    files.addProjectFile,
  );
  const abort = useAbortAssistant();
  const busy = conversation?.busy === true;
  const message = text.trim() || citations.fallback;

  const submit = (e: FormEvent | KeyboardEvent) => {
    e.preventDefault();
    if (!message || busy || disabled || isPending || model.pending || files.blocked) return;
    ask(message, submission);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.keyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) submit(e);
  };

  return (
    <form className={styles.composer} onSubmit={submit} {...citations.drop}>
      <OpencodeRecoveryBanner />
      {citations.feedback}
      {error !== null && <SendError error={error} conversation={conversation} draft={text} />}
      {conversation?.excelProgress && (
        <span className="hint" role="status">
          {EXCEL_COPY.progress(conversation.excelProgress)}
        </span>
      )}
      <div className={styles.inputBox}>
        {onProjectChange && (
          <ConversationProjectSelect value={boundId} projects={projects} onChange={onProjectChange} />
        )}
        {slash.panel}
        <WorkingEnvironment conversation={conversation} projects={projects} />
        <textarea
          {...slash.props}
          ref={inputRef}
          className={styles.input}
          rows={1}
          aria-label={C.inputLabel}
          placeholder={citations.fallback || C.inputPlaceholder}
          value={text}
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            slash.sync(e.currentTarget);
          }}
          onKeyDown={onKeyDown}
          onPaste={pasteFilesInto(files)}
        />
        <AttachmentList draft={files} />
        <div className={styles.inputRow}>
          <div className={styles.inputTools}>
            <AddMenu
              items={[
                { label: ATTACHMENTS_COPY.menuUpload, icon: 'paperclip', onSelect: pickers.pickFile },
                ...(pickers.pickProjectFile === undefined
                  ? []
                  : [
                      {
                        label: ATTACHMENTS_COPY.menuProjectFile,
                        icon: 'folder' as const,
                        onSelect: pickers.pickProjectFile,
                      },
                    ]),
                ...context.items,
                ...slash.items,
              ]}
              onOpen={context.capture}
            />
            {slash.controls}
            <PermissionPicker
              agentRole={conversation?.agent?.role}
              value={chatMode}
              disabled={changeMode.isPending}
              onChange={(permissionMode) =>
                conversation ? changeMode.mutate({ id: conversation.id, permissionMode }) : setDraftMode(permissionMode)
              }
            />
            {changeMode.isError && <ErrorState error={changeMode.error} />}
            {model.picker}
          </div>
          <div className={styles.inputEnd}>
            {conversation !== undefined && <UsageButton conversationId={conversation.id} usage={conversation.usage} />}
            {busy && conversation !== undefined ? (
              <button
                type="button"
                className={styles.send}
                data-variant="stop"
                aria-label={C.stop}
                title={C.stop}
                disabled={abort.isPending}
                onClick={() => abort.mutate(conversation.id)}
              >
                <Icon name="stop" size="sm" />
              </button>
            ) : (
              <button
                type="submit"
                className={styles.send}
                aria-label={C.send}
                title={C.send}
                disabled={!message || isPending || disabled || model.pending || files.blocked}
              >
                {isPending ? <span className="spin" aria-hidden="true" /> : <Icon name="arrowUp" size="sm" />}
              </button>
            )}
          </div>
        </div>
      </div>
      {pickers.elements}
      {context.elements}
    </form>
  );
}
