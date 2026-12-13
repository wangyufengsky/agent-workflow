import {
  type AssistantConversationDTO,
  ErrorCode,
  type SkillRef,
  type TransferSource,
  type WorkspaceReference,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import s from './task-transfer.module.css';
import { transferTargetQuery } from './task-transfer.queries.ts';
import { fileQuery, inWorkspace } from './workspace-state.ts';

export type TransferDraft = {
  draftKey?: string | undefined;
  conversation: AssistantConversationDTO | undefined;
  ensureConversation: (projectId: string) => Promise<AssistantConversationDTO>;
  started: (task: { id: string; title: string }) => void;
  seq: number | undefined;
  skills: SkillRef[];
  initialAttachmentIds: string[];
  attachments: { id: string; name: string }[];
  messages: { seq: number; text: string; author: string }[];
  older: ReactNode;
};
export type TransferSelection = () => Promise<Omit<TransferSource, 'requestId'>>;

function ChangedFile({
  conversation: c,
  path,
  remove,
  add,
  selected,
}: {
  conversation: AssistantConversationDTO | undefined;
  path: string;
  remove: () => void;
  add: (item: WorkspaceReference) => void;
  selected: boolean;
}) {
  const [open, set] = useState(false);
  return (
    <div>
      <div className={s.row}>
        <code>{path}</code>
        {inWorkspace(c) && (
          <Button size="sm" onClick={() => set(!open)}>
            {selected ? C.changed : C.current}
          </Button>
        )}
        {selected && (
          <Button size="sm" onClick={remove}>
            {C.remove}
          </Button>
        )}
      </div>
      {open && inWorkspace(c) && (
        <FilePreview
          options={fileQuery(c, path)}
          select={(version) => {
            add({ workspaceId: c.workspace.id, path, version });
            set(false);
          }}
        />
      )}
    </div>
  );
}

function FilePreview({
  options,
  select,
}: {
  options: ReturnType<typeof fileQuery>;
  select: (version: string) => void;
}) {
  const q = useQuery({ ...options, staleTime: 0 });
  if (q.isError) return <ErrorState error={q.error} />;
  if (q.isPending || q.isFetching) return <progress />;
  const file = q.data;
  return file.kind === 'text' ? (
    <>
      <pre className={s.preview}>{file.content}</pre>
      <Button onClick={() => select(file.version)}>{C.selected}</Button>
    </>
  ) : (
    <span className="hint">{C.noText}</span>
  );
}

export function transferChangeMessage(error: unknown) {
  if (!(error instanceof ApiError) || error.code !== ErrorCode.AssistantTransferChanged) return;
  const { ref, commit } = error.details ?? {};
  if (typeof ref === 'string' && typeof commit === 'string') return C.recheck(ref, commit);
}

export function useTransferFields(
  draft: TransferDraft | undefined,
  projectId: string,
  workflowId: string | undefined,
  append: (text: string) => void,
) {
  // 只有手动核对过的基准才固定为 ref。默认值来自当前工作区，确认时仍需检查 HEAD 有没有移动。
  const [ref, setRef] = useState('');
  const [typed, edit] = useState<string>();
  const [workspaceFiles, setFiles] = useState<WorkspaceReference[]>([]);
  const [anchor, setAnchor] = useState<number>();
  const target = useQuery(
    transferTargetQuery({
      id: draft?.conversation?.id,
      projectId: draft ? projectId : '',
      workflowId: workflowId ?? '',
      ...(ref && { ref }),
    }),
  );
  if (!draft) return {};
  const data = target.data;
  const pending = typed !== undefined && typed.trim() !== ref;
  const ready = data && !target.isError && !target.isFetching && !pending;
  const selection: TransferSelection | undefined = ready
    ? async () => ({
        id: (await draft.ensureConversation(projectId)).id,
        seq: anchor ?? draft.seq,
        skills: draft.skills,
        workspaceFiles,
        revision: data.revision,
        ...(ref && { ref }),
      })
    : undefined;
  const fields = (reset: () => void) => (
    <section className={s.section} aria-label={C.review}>
      <div className={s.row}>
        <label className={s.row}>
          {C.ref}
          <input className="input" value={typed ?? (ref || data?.ref || '')} onChange={(e) => edit(e.target.value)} />
        </label>
        <Button
          size="sm"
          pending={target.isFetching}
          onClick={() => {
            reset();
            if (pending) setRef(typed.trim());
            else void target.refetch();
            edit(undefined);
          }}
        >
          {C.refresh}
        </Button>
      </div>
      {target.isError && <ErrorState error={target.error} />}
      {pending && <span className="hint">{C.notReady}</span>}
      {data && (
        <>
          <span className="hint">{C.commit(data.commit)}</span>
          <span className="hint">{C.roleList(data.roles)}</span>
          {(data.changes.length > 0 || workspaceFiles.length > 0) && (
            <details open>
              <summary>{C.dirty}</summary>
              {[...new Set([...data.changes, ...workspaceFiles.map((f) => f.path)])].map((path) => (
                <ChangedFile
                  conversation={draft.conversation}
                  path={path}
                  key={path}
                  selected={workspaceFiles.some((f) => f.path === path)}
                  remove={() => setFiles(workspaceFiles.filter((f) => f.path !== path))}
                  add={(item) => setFiles([...workspaceFiles.filter((f) => f.path !== path), item])}
                />
              ))}
            </details>
          )}
        </>
      )}
      {(draft.messages.length > 0 || draft.older) && (
        <details>
          <summary>{C.more}</summary>
          {draft.older}
          {draft.messages.map((m) => (
            <div key={m.seq} className={s.section}>
              <div className={s.row}>
                {m.author}
                <Button
                  size="sm"
                  onClick={() => {
                    append(m.text);
                    setAnchor(m.seq);
                  }}
                >
                  {C.add}
                </Button>
              </div>
              <div className={s.preview}>{m.text}</div>
            </div>
          ))}
        </details>
      )}
    </section>
  );
  return { selection, fields, ref: data?.ref, fileCount: workspaceFiles.length };
}
