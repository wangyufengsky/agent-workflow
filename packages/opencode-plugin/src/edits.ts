import type { Hooks } from '@opencode-ai/plugin';

type Tool = Parameters<NonNullable<Hooks['tool.execute.before']>>[0];

// 只转交 Build 的工具边界和路径。版本由后端从已绑定的工作目录读取，命令和文件正文不进此通道。
export function editReporter(directory: string, api: string, token: string, buildAgent: string) {
  const sessions = new Set<string>();
  return {
    agent(session: string, agent: string) {
      if (agent === buildAgent) sessions.add(session);
      else sessions.delete(session);
    },
    forget(session: string) {
      sessions.delete(session);
    },
    async record({ tool, sessionID, callID }: Tool, phase: 'before' | 'after', args: Record<string, unknown>) {
      if (!sessions.has(sessionID)) return;
      const paths: string[] = [];
      if (tool === 'apply_patch' && typeof args.patchText === 'string') {
        for (const match of args.patchText.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
          if (match[1]) paths.push(match[1].trim());
        }
      } else if (['write', 'edit', 'multiedit'].includes(tool) && typeof args.filePath === 'string') {
        paths.push(args.filePath);
      } else if (tool !== 'bash' && tool !== 'agent-workflow-app_user_skill') return;
      const res = await fetch(api, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessionID,
          directory,
          callId: callID,
          phase,
          paths,
        }),
      });
      if (!res.ok) throw new Error(`AW file change tracking failed: ${res.status}`);
    },
  };
}
