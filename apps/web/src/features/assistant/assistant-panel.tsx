import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { Character } from '../companion/character.tsx';
import styles from './assistant.module.css';
import { conversationsQuery, useDeleteConversation } from './assistant.queries.ts';
import { AssistantWelcome } from './assistant-welcome.tsx';
import { Composer } from './composer.tsx';
import { ConversationContinuation } from './conversation-continuation.tsx';
import { ConversationMenu } from './conversation-menu.tsx';
import { MessageList } from './message-list.tsx';
import { PinnedTodoBar } from './pinned-todo-bar.tsx';
import { SessionTimerButton } from './session-timers.tsx';
import { SourceBar } from './source-bar.tsx';
import { WaitBar } from './wait-bar.tsx';

/** The panel's content: conversations, the message stream and the input; Esc closes it. */
function Panel({ open, docked, onClosed }: { open: boolean; docked: boolean; onClosed: () => void }) {
  const setOpen = useUiStore((s) => s.setAssistantOpen);
  const activeId = useUiStore((s) => s.activeConversationId);
  const setActive = useUiStore((s) => s.setActiveConversation);
  const conversations = useQuery(conversationsQuery);
  const remove = useDeleteConversation();
  const [deleting, setDeleting] = useState(false);
  const [draft, setDraft] = useState<{ activeId: string | null; projectId: string | null } | null>(null);
  const [initialized, setInitialized] = useState(false);
  useEffect(() => {
    const showSelected = () => setDraft(null);
    window.addEventListener('aw:personal-target', showSelected);
    return () => window.removeEventListener('aw:personal-target', showSelected);
  }, []);
  const input = useRef<HTMLTextAreaElement>(null);
  const aside = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const list = conversations.data ?? [];
  // 缓存可能先出现新会话，再送出首条消息。空列表的输入框要保持草稿，直到发送成功并选中新会话。
  if (!initialized && conversations.isSuccess) {
    setInitialized(true);
    if (list.every((c) => c.archived || c.delegationParentId) && activeId === null)
      setDraft({ activeId, projectId: null });
  }
  const menuActive = list.find((c) => c.id === activeId) ?? list.find((c) => !c.archived && !c.delegationParentId);
  const drafting = draft !== null && draft.activeId === activeId;
  const active = drafting ? undefined : menuActive;
  const busy = active?.busy === true;
  useEffect(() => {
    setDraft((current) => (current?.activeId === activeId ? current : null));
  }, [activeId]);

  useEffect(() => {
    const focused = document.activeElement;
    // 历史尚未加载时输入框不可用，打开面板先把焦点交给侧栏。读取完成后，若焦点仍在侧栏或已丢失，再聚焦输入框。
    if (open && (!wasOpen.current || focused === aside.current || focused === document.body)) {
      if (conversations.isPending) aside.current?.focus();
      else input.current?.focus();
    }
    wasOpen.current = open;
  }, [open, conversations.isPending]);

  return (
    <ConversationContinuation conversation={active} onContinued={setActive}>
      <aside
        ref={aside}
        tabIndex={-1}
        className={styles.panel}
        data-state={open ? 'open' : 'closed'}
        data-busy={busy || undefined}
        data-docked={docked || undefined}
        inert={!open}
        aria-label={C.panel}
        onKeyDown={(e) => {
          // Portals and the switcher handle Esc without closing the panel underneath them.
          if (
            e.key === 'Escape' &&
            e.target instanceof Node &&
            e.currentTarget.contains(e.target) &&
            e.currentTarget.querySelector(':popover-open') === null
          )
            setOpen(false);
        }}
        onAnimationEnd={(e) => {
          if (!open && e.target === e.currentTarget) onClosed();
        }}
      >
        <header className={styles.head}>
          <Character mood={busy ? 'thinking' : undefined} />
          {menuActive === undefined ? (
            <span className={styles.headTitle}>{drafting ? C.newConversation : C.panel}</span>
          ) : (
            <ConversationMenu
              conversations={list}
              active={menuActive}
              draft={drafting}
              onSelect={(id) => {
                setDraft(null);
                setActive(id);
              }}
            />
          )}
          <span className="grow" />
          {active && <SessionTimerButton key={active.id} id={active.id} compact />}
          <IconButton
            icon="plus"
            label={C.newConversation}
            onClick={() => {
              window.dispatchEvent(new Event('aw:personal-stop'));
              setDraft({ activeId, projectId: drafting ? draft.projectId : (active?.projectId ?? null) });
            }}
          />
          {active !== undefined && (
            <IconButton icon="trash" label={C.deleteConversation} onClick={() => setDeleting(true)} />
          )}
          <IconButton icon="x" label={C.close} onClick={() => setOpen(false)} />
        </header>
        {active && <SourceBar conversation={active} />}
        <div className={styles.messages} data-testid="assistant-messages">
          {conversations.isError && (
            <ErrorState error={conversations.error} onRetry={() => void conversations.refetch()} />
          )}
          {active === undefined ? (
            conversations.isSuccess && (
              <div className={styles.feed}>
                <AssistantWelcome conversation={undefined} projectId={drafting ? draft.projectId : null} />
              </div>
            )
          ) : (
            <MessageList key={active.id} conversation={active} />
          )}
        </div>
        {active && <PinnedTodoBar key={`todo-${active.id}`} conversation={active} />}
        {active && <WaitBar id={active.id} />}
        <Composer
          key={active?.id ?? 'draft'}
          conversation={active}
          inputRef={input}
          disabled={conversations.isPending}
          projectId={drafting ? draft.projectId : null}
          onProjectChange={(projectId) => setDraft({ activeId, projectId })}
        />
        {active !== undefined && deleting && (
          <Dialog
            open
            onOpenChange={setDeleting}
            title={C.deleteConversation}
            footer={
              <Button
                variant="danger"
                pending={remove.isPending}
                onClick={() =>
                  remove.mutate(active.id, {
                    onSuccess: () => {
                      setDeleting(false);
                    },
                  })
                }
              >
                {C.deleteConversation}
              </Button>
            }
          >
            <p>{C.deleteConfirm}</p>
            {remove.isError && <ErrorState error={remove.error} />}
          </Dialog>
        )}
      </aside>
    </ConversationContinuation>
  );
}

/**
 * 任务的原生预览打开时给助手留出一列，其他页面用浮动面板。关闭动画结束后卸载，主页在正文显示对话。
 */
export function AssistantPanel({ docked }: { docked: boolean }) {
  const onHome = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  const open = useUiStore((s) => s.assistantOpen) && !onHome;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return mounted ? <Panel open={open} docked={docked} onClosed={() => setMounted(false)} /> : null;
}
