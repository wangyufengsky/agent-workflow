import { type ReactNode, useId, useLayoutEffect, useRef } from 'react';
import { Icon, type IconName } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import { TABS_COPY as C } from '../../copy/workspace-tabs.ts';
import { draggableFile } from './conversation-references.tsx';
import {
  activateTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  moveTab,
  newWorkspaceTab,
  tabKey,
  updateWorkbench,
  useWorkbench,
  type WorkspaceTab,
} from './workspace-state.ts';
import s from './workspace-tabs.module.css';

export const tabIcon = {
  collaboration: 'users',
  git_review: 'git',
  design: 'file',
  initiative: 'list',
  batch: 'layers',
  schedule: 'clock',
  task: 'list',
  knowledge: 'book',
  deck: 'slides',
  delegation: 'team',
  tasks: 'list',
  inbox: 'inbox',
  start: 'plus',
  file: 'file',
  files: 'folder',
  context: 'gauge',
  server: 'server',
  terminal: 'terminal',
  browser: 'browser',
  preview: 'browser',
  replay: 'play',
  test: 'browser',
  tools: 'tool',
  changes: 'layers',
  diff: 'layers',
} satisfies Record<WorkspaceTab['kind'], IconName>;
export const tabLabels = { ...D, ...C };
export function tabLabel(tab: WorkspaceTab, names: ReadonlyMap<string, string>) {
  if (tab.kind === 'file') return tab.path.split('/').at(-1) ?? tab.path;
  if (tab.kind === 'diff') return C.diff(tab.path);
  if (tab.kind === 'terminal' && tab.id) return names.get(tab.id) ?? D.terminal;
  if (tab.kind === 'browser' && tab.id) return names.get(tab.id) ?? D.browser;
  if ('taskId' in tab && names.has(tab.taskId)) return tabLabels[tab.kind] + ' · ' + names.get(tab.taskId);
  if ('title' in tab) return names.get(tabKey(tab)) ?? tab.title ?? tabLabels[tab.kind];
  return tabLabels[tab.kind];
}
export function WorkspaceTabs({
  id,
  refresh,
  close,
  names,
  status,
}: {
  status?: ReactNode;
  id: string;
  refresh?: (() => void) | undefined;
  close: () => void;
  names: ReadonlyMap<string, string>;
}) {
  const { tabs, active, expanded } = useWorkbench(id);
  const menu = useId();

  const options = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef(false);
  const index = tabs.findIndex((tab) => tabKey(tab) === active);
  useLayoutEffect(() => {
    if (!active || !tabs[index]) return;
    const selected = list.current?.querySelectorAll('button[role="tab"]').item(index);
    if (!(selected instanceof HTMLButtonElement)) return;
    selected.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focus.current) {
      selected.focus();
      focus.current = false;
    }
  }, [index, active, tabs]);
  function choose(tab: WorkspaceTab) {
    focus.current = true;
    activateTab(id, tab);
  }
  function remove(tab: WorkspaceTab) {
    focus.current = true;
    if (tabs.length === 1) close();
    closeTab(id, tabKey(tab));
  }
  return (
    <div className={s.bar} data-window-bar>
      <div className={s.strip} ref={list} role="tablist" aria-label={C.label}>
        {tabs.map((tab, index) => {
          const key = tabKey(tab);
          const title = tabLabel(tab, names);
          const file = tab.kind === 'file' ? draggableFile(id, tab, tab.path) : undefined;
          const on = key === active;
          return (
            <div
              role="presentation"
              key={key}
              className={s.tab}
              data-business={'businessRef' in tab || undefined}
              data-selected={on || undefined}
            >
              <button
                draggable
                onDragStart={(e) => {
                  file?.onDragStart(e);
                  e.dataTransfer.setData('application/x-aw-tab', key);
                  if (file) e.dataTransfer.effectAllowed = 'copyMove';
                }}
                onDragEnd={file?.onDragEnd}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  moveTab(id, e.dataTransfer.getData('application/x-aw-tab'), index);
                }}
                type="button"
                role="tab"
                aria-selected={on}
                title={'path' in tab ? tab.path : title}
                tabIndex={on ? 0 : -1}
                onClick={() => choose(tab)}
                onKeyDown={(e) => {
                  if (e.key === 'Delete') {
                    e.preventDefault();
                    remove(tab);
                    return;
                  }
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                  e.preventDefault();
                  const target =
                    e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : index + (e.key === 'ArrowLeft' ? -1 : 1);
                  if (e.shiftKey) moveTab(id, key, target);
                  else {
                    const next = tabs[(target + tabs.length) % tabs.length];
                    if (next) choose(next);
                  }
                }}
              >
                <Icon name={tabIcon[tab.kind]} size="sm" />
                <span className="ellipsis">{title}</span>
              </button>
              <IconButton icon="x" label={C.close(title)} onClick={() => remove(tab)} />
            </div>
          );
        })}
      </div>
      {status}
      <IconButton icon="plus" label={C.new} onClick={() => newWorkspaceTab(id)} />
      <span className="grow" />
      <IconButton icon="chevDown" popoverTarget={menu} label={C.all} />
      <div id={menu} ref={options} className={s.menu} popover="auto" role="menu" aria-label={C.all}>
        {tabs.map((tab) => (
          <button
            className={s.option}
            type="button"
            key={tabKey(tab)}
            role="menuitem"
            onClick={() => {
              options.current?.hidePopover();
              choose(tab);
            }}
          >
            <Icon size="sm" name={tabIcon[tab.kind]} />
            <span className="grow">{tab.kind === 'file' ? tab.path : tabLabel(tab, names)}</span>
            {tabKey(tab) === active && <Icon name="check" size="sm" />}
          </button>
        ))}
        <hr className={s.separator} />
        <button
          className={s.option}
          type="button"
          role="menuitem"
          disabled={tabs.length <= 1}
          onClick={() => {
            options.current?.hidePopover();
            closeOtherTabs(id);
          }}
        >
          {C.closeOthers}
        </button>
        <button
          className={s.option}
          type="button"
          role="menuitem"
          disabled={index < 0 || index >= tabs.length - 1}
          onClick={() => {
            options.current?.hidePopover();
            closeTabsToRight(id);
          }}
        >
          {C.closeRight}
        </button>
        <button
          className={s.option}
          type="button"
          role="menuitem"
          onClick={() => {
            options.current?.hidePopover();
            close();
            closeAllTabs(id);
          }}
        >
          {C.closeAll}
        </button>
      </div>
      {refresh && <IconButton icon="refresh" label={D.refresh} onClick={refresh} />}
      <IconButton
        icon="expand"
        label={expanded ? C.restore : C.full}
        onClick={() => updateWorkbench(id, { expanded: !expanded })}
      />
      <IconButton icon="chevRight" label={D.close} onClick={close} />
    </div>
  );
}
