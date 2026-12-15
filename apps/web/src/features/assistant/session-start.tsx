import type { AssistantConversationDTO } from '@aw/shared';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { EXCHANGE_COPY } from '../../copy/continuity.ts';
import { HOME_COPY } from '../../copy/home.ts';
import { SESSION_COPY as C } from '../../copy/sessions.ts';
import { startContact } from './exchange-contact.tsx';
import { startWork, type WorkRequest } from './transfer-request.ts';

type Props = {
  conversation: AssistantConversationDTO | undefined;
  projectId: string | null;
  seq?: number;
  text?: string;
  returnFocus?: HTMLElement | null;
  close?: () => void;
};
export function WorkChoices({
  conversation,
  projectId,
  close,
  seq,
  text,
  welcome,
  returnFocus,
}: Props & { welcome?: boolean }) {
  const start = (kind: WorkRequest['kind']) => {
    close?.();
    startWork({ kind, id: conversation?.id, projectId, seq, text });
  };
  return (
    <>
      {conversation && !conversation.delegationParentId && !conversation.archived && (
        <Button
          icon="message"
          onClick={() => {
            close?.();
            startContact(conversation.id, text, returnFocus);
          }}
        >
          {EXCHANGE_COPY.contact}
        </Button>
      )}
      <Button icon="flow" onClick={() => start('task')}>
        {C.task}
      </Button>
      <Button icon="book" onClick={() => start('knowledge')}>
        {C.knowledge}
      </Button>
      <Button icon="slides" onClick={() => start('deck')}>
        {welcome ? HOME_COPY.deck : C.ppt}
      </Button>
    </>
  );
}
export function StartCollaboration(props: Props & { close: () => void }) {
  const [trigger] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  return (
    <Dialog
      open
      returnFocus={trigger}
      title={C.collaborate}
      description={COLLABORATION_COPY.launchHelp}
      onOpenChange={props.close}
    >
      <div className="col">
        <WorkChoices {...props} returnFocus={trigger} />
      </div>
    </Dialog>
  );
}
