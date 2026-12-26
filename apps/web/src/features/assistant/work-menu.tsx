import { useId, useRef } from 'react';
import { IconButton } from '../../components/icon-button.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { useUiStore } from '../../state/ui.store.ts';
import styles from './session-rail.module.css';
import { useOpenWork, useVisitWorkOwner, type Work, workSelection } from './work-navigation.ts';
import { addWorkReference, revealConversation, type WorkSelection } from './workspace-state.ts';

export function WorkMenu({
  item,
  onVisit,
  compact,
  selection,
}: {
  item: Work;
  selection?: WorkSelection;
  onVisit?: () => void;
  compact?: boolean;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const open = useOpenWork();
  const visit = useVisitWorkOwner();
  function cite() {
    const { conversationId } = item;
    const ui = useUiStore.getState();
    menu.current?.hidePopover();
    onVisit?.();
    addWorkReference(conversationId, selection ?? workSelection(item));
    if (ui.assistantOpen && (ui.assistantRecipient?.id ?? ui.activeConversationId) === conversationId) {
      useUiStore.setState({ assistantRecipient: { id: conversationId } });
      return;
    }
    revealConversation(conversationId, menu.current);
    visit(conversationId);
    ui.focusHomeInput();
  }
  return (
    <>
      <IconButton
        icon="more"
        label={C.workMenu}
        title={C.actionsFor(item.title)}
        popoverTarget={id}
        className={compact ? styles.options : undefined}
      />
      <div ref={menu} id={id} popover="auto" className={styles.menu}>
        <button
          type="button"
          onClick={() => {
            menu.current?.hidePopover();
            onVisit?.();
            open(item, { beside: true, position: selection?.ref });
          }}
        >
          {C.beside}
        </button>
        <button type="button" onClick={cite}>
          {C.addWork}
        </button>
      </div>
    </>
  );
}
