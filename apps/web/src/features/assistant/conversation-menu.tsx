import type { AssistantConversationDTO } from '@aw/shared';
import { AutomationAction } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useRef } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { ASSISTANT_CONTINUATION_COPY } from '../../copy/assistant-continuation.ts';
import { EXCHANGE_COPY } from '../../copy/continuity.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { Character } from '../companion/character.tsx';
import { SkillGenerator } from '../skills/skill-generator.tsx';
import styles from './assistant.module.css';
import { automationQuery, useAutomationAction } from './continuity.queries.ts';
import { useContinueConversation } from './conversation-continuation.tsx';
import { useSessionActions } from './session-actions.tsx';
import { startTransfer } from './transfer-request.ts';
import { openPanel } from './workspace-state.ts';

export const titleOf = (c: AssistantConversationDTO) => (c.title === '' ? C.untitled : c.title);

/**
 * The panel's title doubles as the conversation switcher: a popover list under it (the platform's popover gives
 * light dismiss and Esc; CSS anchor positioning places it).
 */
export function ConversationMenu({
  conversations,
  active,
  onSelect,
  draft = false,
  home = false,
}: {
  conversations: readonly AssistantConversationDTO[];
  active: AssistantConversationDTO;
  onSelect: (id: string) => void;
  draft?: boolean;
  home?: boolean;
}) {
  const automation = useQuery(automationQuery(home && !draft ? active.id : ''));
  const change = useAutomationAction();
  const { items, dialogs } = useSessionActions(active);
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const label = draft ? C.newConversation : titleOf(active);
  const onContinue = useContinueConversation()?.start ?? null;
  return (
    <>
      <button
        type="button"
        className={styles.switcher}
        popoverTarget={id}
        aria-label={C.switchConversation}
        title={label}
      >
        <span className="ellipsis">{label}</span>
        <span className={styles.switcherChevron} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </button>
      <div ref={menu} id={id} popover="auto" className={styles.menu} role="menu" aria-label={C.conversations}>
        {home && (
          <>
            {!draft && !active.delegationParentId && (
              <>
                <button
                  type="button"
                  className={styles.menuItem}
                  role="menuitem"
                  onClick={() => {
                    menu.current?.hidePopover();
                    openPanel(active.id, 'rules');
                  }}
                >
                  {TABS_COPY.rules}
                </button>
                {automation.data && (
                  <button
                    type="button"
                    className={styles.menuItem}
                    role="menuitem"
                    disabled={change.isPending}
                    onClick={() => {
                      const data = automation.data;
                      if (data)
                        change.mutate(
                          {
                            id: active.id,
                            action: data.paused ? AutomationAction.Resume : AutomationAction.Pause,
                            generation: data.generation,
                          },
                          { onSuccess: () => menu.current?.hidePopover() },
                        );
                    }}
                  >
                    {automation.data.paused ? EXCHANGE_COPY.resume : EXCHANGE_COPY.pause}
                  </button>
                )}
                {change.isError && <ErrorState error={change.error} />}
              </>
            )}
            {items.map((item) => (
              <button
                type="button"
                className={styles.menuItem}
                role="menuitem"
                key={item.label}
                onClick={() => {
                  menu.current?.hidePopover();
                  item.run();
                }}
              >
                {item.label}
              </button>
            ))}
            <button
              type="button"
              className={styles.menuItem}
              role="menuitem"
              onClick={() => {
                menu.current?.hidePopover();
                startTransfer(active);
              }}
            >
              {TRANSFER_COPY.action}
            </button>
          </>
        )}
        {!draft && !active.busy && active.title !== '' && (
          <SkillGenerator conversation={active} menu={menu} menuClass={styles.menuItem} />
        )}
        {onContinue !== null && (
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={() => {
              menu.current?.hidePopover();
              onContinue();
            }}
          >
            <Icon name="split" size="sm" />
            {ASSISTANT_CONTINUATION_COPY.action}
          </button>
        )}
        {conversations
          .filter((c) => !c.archived && !c.delegationParentId)
          .map((c) => (
            <button
              key={c.id}
              type="button"
              role="menuitemradio"
              data-testid={`conversation-${c.id}`}
              aria-checked={!draft && c.id === active.id}
              title={titleOf(c)}
              className={styles.menuItem}
              onClick={() => {
                onSelect(c.id);
                menu.current?.hidePopover();
              }}
            >
              {c.continuation !== null && (
                <span
                  role="img"
                  aria-label={ASSISTANT_CONTINUATION_COPY.action}
                  title={ASSISTANT_CONTINUATION_COPY.action}
                >
                  <Icon name="split" size="sm" />
                </span>
              )}
              <span className="ellipsis grow">{titleOf(c)}</span>
              {c.busy && <Character size="xs" mood="thinking" />}
              {!draft && c.id === active.id && <Icon name="check" size="sm" />}
            </button>
          ))}
      </div>
      {dialogs}
    </>
  );
}
