import type { AssistantConversationDTO } from '@aw/shared';
import { create } from 'zustand';

export type WorkRequest = {
  kind: 'task' | 'knowledge' | 'deck';
  id: string | undefined;
  projectId: string | null;
  seq?: number | undefined;
  text?: string | undefined;
};
export const useTransferRequest = create<{ request: WorkRequest | null }>(() => ({ request: null }));
export function startWork(request: WorkRequest) {
  useTransferRequest.setState({ request });
}
export function startTransfer(c: AssistantConversationDTO) {
  startWork({ kind: 'task', id: c.id, projectId: c.projectId });
}
