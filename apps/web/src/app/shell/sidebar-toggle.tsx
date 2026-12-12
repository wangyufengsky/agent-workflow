import { createContext, useContext } from 'react';
import { IconButton } from '../../components/icon-button.tsx';
import { NAV_COPY as C } from '../../copy/nav.ts';

export const SidebarContext = createContext<(() => void) | null>(null);

export function SidebarToggle() {
  const open = useContext(SidebarContext);
  return open ? <IconButton label={C.openSidebar} icon="list" onClick={open} /> : null;
}
