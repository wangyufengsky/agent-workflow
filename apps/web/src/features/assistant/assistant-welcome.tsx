import type { AssistantConversationDTO } from '@aw/shared';
import { useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { HOME_COPY } from '../../copy/home.ts';
import { Character } from '../companion/character.tsx';
import styles from './assistant.module.css';
import { WorkChoices } from './session-start.tsx';
import { useAsk, useDraftPermission } from './use-ask.ts';

type Props = {
  conversation: AssistantConversationDTO | undefined;
  projectId: string | null;
};

/** 普通草稿在欢迎区选项目。已建会话的项目与工作区在标题栏，直接沿用该会话。 */
export function HomeWelcome({ children, ...props }: Props & { text?: string; children?: ReactNode }) {
  return (
    <div className={styles.homeWelcome}>
      <div className={styles.homeLogo} aria-hidden="true">
        <Icon name="logo" />
      </div>
      <h2>{HOME_COPY.welcome}</h2>
      <p className={styles.homeHint}>{HOME_COPY.welcomeHint}</p>
      {children}
      <div className={styles.choices}>
        <WorkChoices welcome {...props} />
      </div>
    </div>
  );
}

export function AssistantWelcome({
  conversation,
  projectId = null,
}: {
  conversation: AssistantConversationDTO | undefined;
  projectId?: string | null;
}) {
  const home = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  if (home && conversation) return <HomeWelcome conversation={conversation} projectId={conversation.projectId} />;
  return <PanelWelcome conversation={conversation} projectId={projectId} />;
}

function PanelWelcome({ conversation, projectId }: Props) {
  const { ask, isPending, error } = useAsk();
  const [permission] = useDraftPermission(projectId);
  return (
    <div className={styles.welcome}>
      <Character size="lg" />
      <h2 className={styles.greeting}>{C.greeting}</h2>
      <p className={styles.welcomeBody}>{C.empty}</p>
      <div className={styles.suggestions}>
        {C.suggestions.map((text) => (
          <button
            key={text}
            type="button"
            className={styles.suggestion}
            disabled={isPending}
            onClick={() => ask(text, conversation, undefined, [], projectId, [], permission)}
          >
            {text}
          </button>
        ))}
      </div>
      {error !== null && <ErrorState error={error} />}
    </div>
  );
}
