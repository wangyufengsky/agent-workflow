import type { AssistantConversationDTO } from '@aw/shared';
import { useId } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { HOME_COPY } from '../../copy/home.ts';
import { SESSION_COPY as C } from '../../copy/sessions.ts';
import styles from './assistant.module.css';
import { startWork, useWorkOpener, type WorkRequest } from './transfer-request.ts';

type Props = {
  conversation: AssistantConversationDTO | undefined;
  projectId: string | null;
  seq?: number;
  text?: string;
};

const WELCOME_ITEMS = [
  {
    kind: 'task',
    icon: 'flow',
    tone: 'accent',
    label: C.task,
    desc: HOME_COPY.welcomeChoices.task,
  },
  {
    kind: 'knowledge',
    icon: 'book',
    tone: 'done',
    label: C.knowledge,
    desc: HOME_COPY.welcomeChoices.knowledge,
  },
  {
    kind: 'deck',
    icon: 'slides',
    tone: 'wait',
    label: HOME_COPY.deck,
    desc: HOME_COPY.welcomeChoices.deck,
  },
] as const;

export function WorkChoices({
  conversation,
  projectId,
  seq,
  text,
  welcome,
  takeOpener,
}: Props & { welcome?: boolean; takeOpener?: () => Element | null }) {
  const baseId = useId();
  const start = (kind: WorkRequest['kind']) => {
    startWork({ kind, id: conversation?.id, projectId, seq, text, opener: takeOpener?.() });
  };
  if (welcome) {
    return (
      <>
        {WELCOME_ITEMS.map((item) => {
          const descId = `${baseId}-${item.kind}`;
          return (
            <button
              key={item.kind}
              type="button"
              className={styles.choiceCard}
              aria-label={item.label}
              aria-describedby={descId}
              onClick={() => start(item.kind)}
            >
              <span className={styles.choiceIcon} data-tone={item.tone} aria-hidden="true">
                <Icon name={item.icon} />
              </span>
              <span className={styles.choiceText}>
                <span className={styles.choiceTitle}>{item.label}</span>
                <span id={descId} className={styles.choiceDesc}>
                  {item.desc}
                </span>
              </span>
            </button>
          );
        })}
      </>
    );
  }
  return (
    <>
      <Button icon="flow" onClick={() => start('task')}>
        {C.task}
      </Button>
      <Button icon="book" onClick={() => start('knowledge')}>
        {C.knowledge}
      </Button>
      <Button icon="slides" onClick={() => start('deck')}>
        {C.ppt}
      </Button>
    </>
  );
}
export function StartCollaboration({ close, ...props }: Props & { close: () => void }) {
  const opener = useWorkOpener();
  function takeOpener() {
    const source = opener.current;
    opener.current = null;
    close();
    return source;
  }
  return (
    <Dialog open title={C.collaborate} description={COLLABORATION_COPY.launchHelp} onOpenChange={close}>
      <div className="col">
        <WorkChoices {...props} takeOpener={takeOpener} />
      </div>
    </Dialog>
  );
}
