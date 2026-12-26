import type { AssistantConversationDTO } from '@aw/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { originalSession } from './reading-position.ts';
import { openWorkspaceTab, updateWorkbench } from './workspace-state.ts';

/** 目录入口打开实际持有者。工作区的变更数包含本地修改，不沿用某一轮的筛选。 */
export function WorkspacePanelLink({
  conversation,
  panel,
  visit,
  children,
}: {
  conversation: AssistantConversationDTO;
  panel: 'changes' | 'terminal';
  visit: () => void;
  children: string;
}) {
  const client = useQueryClient();
  return (
    <Link
      to={ROUTES.home}
      search={originalSession(conversation)}
      onClick={() => {
        if (panel === 'changes') {
          updateWorkbench(conversation.id, { turn: false });
          openWorkspaceTab(conversation.id, { kind: panel });
        } else {
          // 列表可能早已打开。仅重读该会话的选择列表，按最新进程数定位。
          void client.resetQueries({ queryKey: queryKeys.assistantTerminals(conversation.id), exact: true });
          openWorkspaceTab(conversation.id, { kind: panel, selectRunning: true });
        }
        visit();
      }}
    >
      {children}
    </Link>
  );
}
