import { ASSISTANT_TITLE_MAX_CHARS, type AssistantConversationDTO } from '@aw/shared';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { useDeleteConversation, useUpdateConversation } from './assistant.queries.ts';
export function useSessionActions(c: AssistantConversationDTO) {
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const [title, setTitle] = useState('');
  const update = useUpdateConversation();
  const remove = useDeleteConversation();
  const close = () => setDialog(null);
  const items = [
    {
      label: C.rename,
      run: () => {
        setTitle(c.title);
        setDialog('rename');
      },
    },
    { label: c.pinned ? C.unpin : C.pin, run: () => update.mutate({ id: c.id, pinned: !c.pinned }) },
    { label: c.archived ? C.restore : C.archive, run: () => update.mutate({ id: c.id, archived: !c.archived }) },
    { label: A.deleteConversation, run: () => setDialog('delete') },
  ];
  const dialogs = (
    <>
      {update.isError && !dialog && <ErrorState error={update.error} />}
      {dialog === 'rename' && (
        <Dialog open onOpenChange={close} title={C.rename}>
          <form
            className="col"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate({ id: c.id, title }, { onSuccess: close });
            }}
          >
            <input
              className="input"
              aria-label={C.rename}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={ASSISTANT_TITLE_MAX_CHARS}
            />
            {update.isError && <ErrorState error={update.error} />}
            <Button type="submit" variant="primary" pending={update.isPending} disabled={!title.trim()}>
              {COMMON_COPY.save}
            </Button>
          </form>
        </Dialog>
      )}
      {dialog === 'delete' && (
        <Dialog
          open
          onOpenChange={close}
          title={A.deleteConversation}
          description={c.title || A.untitled}
          footer={
            <Button variant="danger" pending={remove.isPending} onClick={() => remove.mutate(c.id)}>
              {A.deleteConversation}
            </Button>
          }
        >
          <p>{A.deleteConfirm}</p>
          {remove.isError && <ErrorState error={remove.error} />}
        </Dialog>
      )}
    </>
  );
  return { items, dialogs };
}
