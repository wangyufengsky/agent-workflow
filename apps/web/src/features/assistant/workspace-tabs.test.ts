import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeAllTabs,
  closeOtherTabs,
  closeTabsToRight,
  openWorkspaceTab,
  tabKey,
  updateWorkbench,
  workbenchView,
} from './workspace-state.ts';

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  });
  updateWorkbench('c1', { tabs: [], active: null, open: false, expanded: false });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workspace tab bulk close actions', () => {
  it('closes tabs to the right, other tabs, and all tabs cleanly', () => {
    const id = 'c1';
    openWorkspaceTab(id, { kind: 'files' });
    openWorkspaceTab(id, { kind: 'tools' });
    openWorkspaceTab(id, { kind: 'context' });
    openWorkspaceTab(id, { kind: 'changes' });

    closeTabsToRight(id, 'tools');
    expect(workbenchView(id).tabs.map(tabKey)).toEqual(['files', 'tools']);
    expect(workbenchView(id).active).toBe('tools');
    expect(workbenchView(id).open).toBe(true);

    closeOtherTabs(id, 'files');
    expect(workbenchView(id).tabs.map(tabKey)).toEqual(['files']);
    expect(workbenchView(id).active).toBe('files');

    updateWorkbench(id, { expanded: true });
    closeAllTabs(id);
    expect(workbenchView(id).tabs).toEqual([]);
    expect(workbenchView(id).active).toBeNull();
    expect(workbenchView(id).open).toBe(false);
    expect(workbenchView(id).expanded).toBe(false);
    expect(storage.get(`aw.workbench.open.${id}`)).toBe('false');
  });
});
