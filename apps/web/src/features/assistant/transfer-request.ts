import type { AssistantConversationDTO } from '@aw/shared';
import { useEffect, useRef } from 'react';
import { create } from 'zustand';

export type WorkRequest = {
  kind: 'task' | 'knowledge' | 'deck';
  id: string | undefined;
  projectId: string | null;
  seq?: number | undefined;
  text?: string | undefined;
  opener?: Element | null | undefined;
};

// 选择器和表单按顺序挂载，只有最后取消的弹层负责把焦点还给最初的入口。
export function useWorkOpener(source = document.activeElement) {
  const opener = useRef(source);
  useEffect(() => {
    return () => {
      if (document.activeElement === document.body && opener.current instanceof HTMLElement)
        opener.current.focus({ preventScroll: true });
    };
  }, []);
  return opener;
}

export const useTransferRequest = create<{ request: WorkRequest | null }>(() => ({ request: null }));
export function startWork(request: WorkRequest) {
  useTransferRequest.setState({ request });
}
export function startTransfer(c: AssistantConversationDTO) {
  startWork({ kind: 'task', id: c.id, projectId: c.projectId });
}
