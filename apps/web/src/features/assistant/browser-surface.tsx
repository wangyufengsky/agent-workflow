import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { create } from 'zustand';
import { ROUTES } from '../../app/routes.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { BrowserPage } from '../browser/browser.page.tsx';

const useShare = create<{ text: string | null }>(() => ({ text: null }));

/** 只插入用户确认的文字，等待用户主动发送。侧栏还在读取对话时先保留本次选择。 */
export function useBrowserShare(text: string, change: (value: string) => void, ready: boolean) {
  const share = useShare((s) => s.text);
  useEffect(() => {
    if (!ready || share === null || useShare.getState().text !== share) return;
    useShare.setState({ text: null });
    change([text, share].filter(Boolean).join('\n\n'));
  }, [share, text, change, ready]);
}

export function BrowserSurface({
  besideConversation = false,
  workspace,
}: {
  besideConversation?: boolean;
  workspace?: { id: string; tabId?: string | undefined };
}) {
  const open = useUiStore((s) => s.assistantOpen);
  const navigate = useNavigate();
  return (
    <BrowserPage
      split={besideConversation || open}
      workspace={workspace}
      onToggleSplit={() => {
        if (besideConversation) void navigate({ to: ROUTES.browser, state: { assistantReturn: crypto.randomUUID() } });
        else useUiStore.setState({ assistantOpen: !open });
      }}
      onShare={(text) => {
        useShare.setState({ text });
        if (besideConversation) useUiStore.getState().focusHomeInput();
        else useUiStore.setState({ assistantOpen: true });
      }}
    />
  );
}
