import { Platform, WorkbenchTodoStatus } from '@aw/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { type CSSProperties, Suspense, useEffect, useRef, useState } from 'react';
import { CommandPalette, type PaletteItem } from '../../components/command-palette.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { isOverlayOpen } from '../../components/overlay.ts';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { NAV_COPY as C } from '../../copy/nav.ts';
import { PALETTE_COPY } from '../../copy/palette.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { AssistantPanel } from '../../features/assistant/assistant-panel.tsx';
import { useAssistantRequests } from '../../features/assistant/assistant-requests.ts';
import { CollaborationLauncher } from '../../features/assistant/collaboration-launcher.tsx';
import { useAssistantHandoff } from '../../features/assistant/handoff.ts';
import { usePane, usePanelOpen, useWide } from '../../features/assistant/pane.tsx';
import { PreviewBinding } from '../../features/assistant/preview-binding.tsx';
import { useSessionRail } from '../../features/assistant/session-rail.tsx';
import { openPanel, useWorkspaceOpen } from '../../features/assistant/workspace-state.ts';
import { PersonalBrowserGuard } from '../../features/browser/personal-access.tsx';
import { WebsitePrompts } from '../../features/preview/website-prompt.tsx';
import { tasksQuery } from '../../features/tasks/tasks.queries.ts';
import {
  type CaptureRequest,
  OpenQuickCapture,
  QuickCaptureDialog,
} from '../../features/workbench/quick-capture-dialog.tsx';
import { workbenchTodosQuery } from '../../features/workbench/workbench.queries.ts';
import { localTodayDate } from '../../features/workbench/workbench-date.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { NAV_GROUP_ORDER, NAV_ITEMS } from '../navigation.ts';
import { MOD_KEY, UI_PLATFORM } from '../platform.ts';
import { ROUTES } from '../routes.ts';
import { CredentialsBanner } from './credentials-banner.tsx';
import { InboxPanel, useInboxCount } from './inbox-button.tsx';
import { NavLink } from './nav-link.tsx';
import { RuntimeChip } from './runtime-chip.tsx';
import { SidebarContext, SidebarToggle } from './sidebar-toggle.tsx';
import { START_TASK, TaskPanel } from './task-panel.tsx';
import { usePaletteItems } from './use-palette-items.ts';

function toggleAssistant(onHome: boolean) {
  const ui = useUiStore.getState();
  if (onHome && !ui.assistantRecipient) ui.focusHomeInput();
  else ui.setAssistantOpen(!ui.assistantOpen);
}

type Tool = 'inbox' | 'tasks' | 'browser' | 'terminal';
export function AppShell() {
  const navigate = useNavigate();
  const router = useRouter();
  const { pathname, search } = useRouterState({ select: (s) => s.location });
  const home = pathname === ROUTES.home;
  const prefs = pathname === ROUTES.settings || pathname === ROUTES.runtime || pathname === ROUTES.environment;
  const title =
    [...NAV_ITEMS]
      .sort((a, b) => b.route.length - a.route.length)
      .find((i) => pathname === i.route || pathname.startsWith(`${i.route}/`))?.label ?? C.brand;
  const lastHome = useRef<typeof search>(undefined);
  useEffect(() => {
    if (home) lastHome.current = search;
  }, [home, search]);
  const active = useUiStore((s) => s.activeConversationId);
  const id = home ? search.conversation : (active ?? undefined);
  const directed = useUiStore((s) => s.assistantRecipient !== null);
  const roomForPanel = useWide(1360);
  const dockAssistant =
    useUiStore((s) => s.activePreview !== null && !s.activePreview.hidden) ||
    pathname === ROUTES.browser ||
    (directed && roomForPanel);
  const assistantOpen = useUiStore((s) => s.assistantOpen) && (!home || directed);
  const paletteOpen = useUiStore((s) => s.paletteOpen);
  const setPaletteOpen = useUiStore((s) => s.setPaletteOpen);
  const split = useWorkspaceOpen(home ? id : undefined);
  const roomForSidebar = useWide(1180);
  const wide = split ? roomForPanel : roomForSidebar;
  const [expanded, setExpanded] = usePanelOpen('aw.sessions.open', true);
  const [drawer, setDrawer] = useState(false);
  const [more, setMore] = useState(false);
  const [moreFilter, setMoreFilter] = useState('');
  const [panel, setPanel] = useState<'tasks' | 'inbox'>();
  const [capture, setCapture] = useState<CaptureRequest | null>(null);
  const open = wide ? expanded : drawer;
  useEffect(() => {
    if (wide) setDrawer(false);
  }, [wide]);
  useEffect(() => router.subscribe('onResolved', () => setPanel(undefined)), [router]);
  const pane = usePane('sessions', Math.round(Math.max(264, Math.min(305, window.innerWidth / 5))), 192, 380);
  const visit = () => {
    setDrawer(false);
    setMore(false);
    setMoreFilter('');
  };
  const toggle = () => (wide ? setExpanded(!expanded) : setDrawer(!drawer));
  const sessions = useSessionRail(visit);
  const count = useInboxCount();
  const activeTasks = useQuery({ ...tasksQuery(), select: (page) => page.activeCount }).data;
  const openWorkbenchTodos = useQuery({
    ...workbenchTodosQuery(localTodayDate()),
    select: (todos) => todos.filter((t) => t.status !== WorkbenchTodoStatus.Done).length,
  }).data;
  const items = usePaletteItems();
  useAssistantRequests();
  useAssistantHandoff();

  function tool(kind: Tool) {
    visit();
    if (!home && (kind === 'tasks' || kind === 'inbox')) setPanel(kind);
    else if (id) {
      openPanel(id, kind);
      if (!home) void navigate({ to: ROUTES.home, search: { conversation: id } });
    } else if (kind === 'browser') void navigate({ to: ROUTES.browser });
    else if (kind === 'terminal') sessions.develop();
    else setPanel(kind);
  }
  function backToChat() {
    void navigate({ to: ROUTES.home, search: lastHome.current ?? (active ? { conversation: active } : {}) });
  }
  function searchApp() {
    visit();
    setPaletteOpen(true);
  }
  const actions: PaletteItem[] = [
    {
      id: 'newConversation',
      group: PALETTE_COPY.groupActions,
      label: C.newConversation,
      icon: 'edit',
      ...(home ? { shortcut: `${MOD_KEY}N` } : {}),
      run: sessions.newConversation,
    },
    {
      id: 'sidebar',
      group: PALETTE_COPY.groupActions,
      label: open ? C.closeSidebar : C.openSidebar,
      icon: 'layers',
      shortcut: `${MOD_KEY}B`,
      run: toggle,
    },
    {
      id: 'terminal',
      group: PALETTE_COPY.groupActions,
      label: C.terminal,
      icon: 'terminal',
      run: () => tool('terminal'),
    },
    { id: 'archive', group: PALETTE_COPY.groupActions, label: C.archive, icon: 'archive', run: sessions.archive },
  ];
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest('.xterm,.monaco-editor,.cm-editor,[contenteditable="true"]'))
        return;
      if (
        e.altKey &&
        (UI_PLATFORM === Platform.Darwin ? e.metaKey : e.ctrlKey) &&
        (e.code === 'KeyN' || e.key.toLowerCase() === 'n')
      ) {
        e.preventDefault();
        if (!capture) setCapture({});
        return;
      }
      if (e.altKey) return;
      if (e.key === 'Escape' && prefs && !assistantOpen && !isOverlayOpen()) {
        if (
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement
        )
          e.target.blur();
        else backToChat();
        return;
      }
      if (e.ctrlKey === e.metaKey || !(UI_PLATFORM === Platform.Darwin ? e.metaKey : e.ctrlKey)) return;
      switch (e.key.toLowerCase()) {
        case 'k':
          searchApp();
          break;
        case 'b':
          toggle();
          break;
        case 'j':
          toggleAssistant(home);
          break;
        case 'n':
          if (home) sessions.newConversation();
          else void navigate(START_TASK);
          break;
        case 'u':
          if (!home && !assistantOpen) return;
          window.dispatchEvent(new CustomEvent('aw:attach'));
          break;
        case ',':
          void navigate({ to: ROUTES.settings });
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    const unsubscribe = window.aw?.browser.onShortcut((key) => (key === 'k' ? searchApp() : toggleAssistant(home)));
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('aw:show-sessions', searchApp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('aw:show-sessions', searchApp);
      unsubscribe?.();
    };
  });

  const nav = (
    <nav className="nav" aria-label={C.brand}>
      <div className="row" data-window-bar>
        <span className="grow" />
        <IconButton
          icon="chevLeft"
          label={C.previous}
          onClick={() => {
            visit();
            router.history.back();
          }}
        />
        <IconButton
          icon="chevRight"
          label={C.next}
          onClick={() => {
            visit();
            router.history.forward();
          }}
        />
        <IconButton icon="list" label={C.closeSidebar} onClick={toggle} />
      </div>
      <div className="brand" data-window-bar>
        <Link to={ROUTES.home} aria-label={C.home} className="row grow" onClick={visit}>
          <Icon name="logo" />
          <span className="brand-name ellipsis">{C.brand}</span>
        </Link>
        {sessions.sort}
        <IconButton icon="search" label={C.search} onClick={searchApp} />
      </div>
      <button type="button" className="nav-item" aria-label={C.newConversation} onClick={sessions.newConversation}>
        <Icon name="edit" />
        {C.newConversation}
        {home && <kbd className="hint">{MOD_KEY}N</kbd>}
      </button>
      <Link to={ROUTES.workbench} className="nav-item" onClick={visit}>
        <Icon name="clock" />
        {C.workbench}
        {openWorkbenchTodos !== undefined && openWorkbenchTodos > 0 && (
          <span className="count">{openWorkbenchTodos}</span>
        )}
      </Link>
      <button type="button" className="nav-item" onClick={() => tool('tasks')}>
        <Icon name="list" />
        {C.tasks}
        {activeTasks !== undefined && activeTasks > 0 && <span className="count">{activeTasks}</span>}
      </button>
      <div className="nav-scroll">
        <button type="button" className="nav-item" onClick={() => tool('inbox')}>
          <Icon name="inbox" />
          {C.inbox}
          {count > 0 && (
            <span className="count" data-testid="nav-inbox-count">
              {count}
            </span>
          )}
        </button>
        <button type="button" className="nav-item" onClick={() => tool('browser')}>
          <Icon name="browser" />
          {WORKBENCH_COPY.browser}
        </button>
        <Link to={ROUTES.servers} className="nav-item" onClick={visit}>
          <Icon name="server" />
          {C.servers}
        </Link>
        <button
          type="button"
          className="nav-item"
          aria-expanded={more}
          onClick={() => {
            if (more) setMoreFilter('');
            setMore(!more);
          }}
        >
          <Icon name="more" />
          {C.more}
        </button>
        {more &&
          (() => {
            const q = moreFilter.trim().toLowerCase();
            const match = (label: string) => !q || label.toLowerCase().includes(q);
            const showTerminal = match(C.terminal);
            const showArchive = match(C.archive);
            const groups = NAV_GROUP_ORDER.map((group) => ({
              group,
              items: NAV_ITEMS.filter((i) => i.more && i.group === group && match(i.label)),
            })).filter(
              ({ group, items }) =>
                items.length > 0 || (group === 'workspace' && showTerminal) || (group === 'insights' && showArchive),
            );
            return (
              <div className="nav-more">
                <input
                  type="search"
                  className="input nav-more-search"
                  aria-label={C.filterMore}
                  placeholder={C.filterMore}
                  value={moreFilter}
                  onChange={(e) => setMoreFilter(e.target.value)}
                />
                {groups.length === 0 ? (
                  <span className="hint">{C.noMatchingFeatures}</span>
                ) : (
                  groups.map(({ group, items }) => (
                    <div key={group}>
                      <div className="nav-more-group">{C.moreGroups[group]}</div>
                      {items.map((i) => (
                        <NavLink key={i.id} item={i} onVisit={visit} />
                      ))}
                      {group === 'workspace' && showTerminal && (
                        <button type="button" className="nav-item" onClick={() => tool('terminal')}>
                          <Icon name="terminal" />
                          {C.terminal}
                        </button>
                      )}
                      {group === 'insights' && showArchive && (
                        <button
                          type="button"
                          className="nav-item"
                          onClick={() => {
                            visit();
                            sessions.archive();
                          }}
                        >
                          <Icon name="archive" />
                          {C.archive}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            );
          })()}
        {sessions.rail}
      </div>
      <div className="nav-foot row">
        <RuntimeChip />
        <Link to={ROUTES.settings} className="icon-btn" aria-label={C.settings} title={C.settings} onClick={visit}>
          <Icon name="settings" />
        </Link>
      </div>
      {wide && pane.handle}
    </nav>
  );
  const style: CSSProperties & { '--sidebar-width': string } = {
    '--sidebar-width': wide && expanded ? `${pane.width}px` : '0px',
  };
  return (
    <SidebarContext.Provider value={open ? null : toggle}>
      <div className="app" style={style} data-assistant-docked={(assistantOpen && dockAssistant) || undefined}>
        {wide ? (
          expanded && nav
        ) : (
          <Dialog.Root open={drawer} onOpenChange={setDrawer}>
            <Dialog.Portal>
              <Dialog.Overlay className="scrim" />
              <Dialog.Content className="nav-overlay" aria-describedby={undefined}>
                <Dialog.Title className="sr">{C.brand}</Dialog.Title>
                {nav}
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        )}
        <div className="main">
          {!home && (
            <header className="header" data-window-bar>
              <SidebarToggle />
              {prefs ? (
                <button type="button" className="btn ghost" onClick={backToChat}>
                  <Icon name="chevLeft" />
                  {C.returnToChat}
                </button>
              ) : (
                <h1>{title}</h1>
              )}
              <span className="spacer" />
              <IconButton
                icon="sparkle"
                label={assistantOpen ? ASSISTANT_COPY.close : ASSISTANT_COPY.open}
                aria-pressed={assistantOpen}
                onClick={() => toggleAssistant(false)}
              />
            </header>
          )}
          <CredentialsBanner />
          <PersonalBrowserGuard />
          <div className="work-area">
            <main className="content">
              <PreviewBinding />
              <Suspense fallback={null}>
                <OpenQuickCapture.Provider value={setCapture}>
                  <Outlet />
                </OpenQuickCapture.Provider>
              </Suspense>
            </main>
          </div>
        </div>
        <AssistantPanel docked={dockAssistant} />
        <CollaborationLauncher />
        {sessions.dialogs}
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} items={[...items, ...actions]} />
        <Drawer
          open={panel !== undefined}
          onOpenChange={(open) => {
            if (!open) setPanel(undefined);
          }}
          title={panel === 'tasks' ? C.tasks : C.inbox}
        >
          {panel === 'tasks' ? (
            <TaskPanel conversationId="" />
          ) : (
            <InboxPanel conversationId="" onHandoff={() => setPanel(undefined)} />
          )}
        </Drawer>
        <WebsitePrompts />
        <QuickCaptureDialog request={capture} onClose={() => setCapture(null)} />
      </div>
    </SidebarContext.Provider>
  );
}
