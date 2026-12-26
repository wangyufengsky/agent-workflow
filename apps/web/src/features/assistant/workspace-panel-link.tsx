import type { AssistantConversationDTO } from '@aw/shared';
import { Link } from '@tanstack/react-router';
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
  return (
    <Link
      to={ROUTES.home}
      search={originalSession(conversation)}
      onClick={() => {
        if (panel === 'changes') updateWorkbench(conversation.id, { turn: false });
        // 目录只统计运行中的终端。由终端面板按当前进程选择，避免沿用最近看过的已退出标签。
        openWorkspaceTab(conversation.id, { kind: panel });
        visit();
      }}
    >
      {children}
    </Link>
  );
}
