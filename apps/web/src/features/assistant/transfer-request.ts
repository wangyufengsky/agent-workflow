import { useNavigate } from '@tanstack/react-router';
import { create } from 'zustand';
import { ROUTES } from '../../app/routes.ts';
import { openPanel } from './workspace-state.ts';

export const useTransferRequest = create<{ id: string | null }>(() => ({ id: null }));
export function closeTransfer(id: string) {
  if (useTransferRequest.getState().id === id) useTransferRequest.setState({ id: null });
}

export function useOpenTransfer() {
  const navigate = useNavigate();
  return (id: string) => {
    useTransferRequest.setState({ id });
    openPanel(id, 'collaboration');
    if (window.location.pathname !== ROUTES.home) void navigate({ to: ROUTES.home, search: { conversation: id } });
  };
}
