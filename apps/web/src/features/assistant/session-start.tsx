import type { AssistantConversationDTO } from '@aw/shared';
import { Link } from '@tanstack/react-router';

import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Icon } from '../../components/icon.tsx';
import { SESSION_COPY as C } from '../../copy/sessions.ts';
import { DEFAULT_START_WORKFLOW } from '../home/workflow-icon.ts';
import { useOpenTransfer } from './transfer-request.ts';

export function StartCollaboration({
  conversation,
  projectId,
  close,
}: {
  conversation: AssistantConversationDTO | undefined;
  projectId: string | null;
  close: () => void;
}) {
  const request = useOpenTransfer();
  const search = { projectId: projectId ?? undefined };

  return (
    <Dialog open title={C.collaborate} onOpenChange={close}>
      <div className="col">
        {conversation?.usage.latest ? (
          <Button
            icon="flow"
            onClick={() => {
              close();
              request(conversation.id);
            }}
          >
            {C.task}
          </Button>
        ) : (
          <Link
            className="btn"
            to={ROUTES.home}
            search={{ ...search, workflow: DEFAULT_START_WORKFLOW }}
            onClick={close}
          >
            <Icon name="flow" />
            {C.task}
          </Link>
        )}
        <Link className="btn" to={ROUTES.knowledge} search={search} onClick={close}>
          <Icon name="book" />
          {C.knowledge}
        </Link>
        <Link className="btn" to={ROUTES.pptNew} search={search} onClick={close}>
          <Icon name="slides" />
          {C.ppt}
        </Link>
      </div>
    </Dialog>
  );
}
