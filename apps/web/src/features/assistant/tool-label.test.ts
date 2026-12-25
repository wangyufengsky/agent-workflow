import { AssistantToolName, MCP_APP_CALL, MCP_APP_TOOLS, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { describeTool, shortenPath, summarizeCommand } from './tool-label.ts';

const app = (name: string) => `${MCP_ASSISTANT_TOOL_PREFIX}${name}`;

describe('助手工具调用的显示', () => {
  it('区分查找和查看工具用法，不把通用入口的未核验参数翻译为业务操作', () => {
    expect(describeTool(app(MCP_APP_TOOLS), { action: 'search', query: '上次审查' })).toEqual({
      title: '查找可用工具',
      subject: '上次审查',
    });
    expect(describeTool(app(MCP_APP_TOOLS), { action: 'describe', query: 'git-review' })).toEqual({
      title: '查看工具用法',
      subject: 'Git 审查',
    });
    expect(describeTool(app(MCP_APP_TOOLS), { action: 'describe', query: 'gitReviews_get' }).subject).toBe(
      '查看 AI 审查',
    );
    expect(describeTool(`external_${MCP_APP_TOOLS}`, {}).title).toBe('使用外部工具');
    expect(describeTool(app(MCP_APP_CALL), { name: 'gitReviews_start', args: {} })).toEqual({ title: '使用应用工具' });
  });

  it('应用的操作用操作标题，不出现内部工具名', () => {
    const info = describeTool(app('projects_create'), { repoPath: '/repo', name: '库存服务' });
    expect(info.title).toBe('添加项目');
    expect(info.operation?.id).toBe('projects.create');
  });

  it('助手专用工具与 opencode 原生工具用动作描述，原生工具带上它处理的对象', () => {
    expect(describeTool(app(AssistantToolName.OpenPage), { page: 'inbox' }).title).toBe('打开页面');
    expect(describeTool('read', { filePath: '/data/assistant/files/c1/周报.md' })).toEqual({
      title: '读取文件',
      subject: '周报.md',
    });
    expect(describeTool('bash', { command: 'ls src' }).subject).toBe('ls src');
    expect(describeTool('todoread', {}).title).toBe('查看待办');
  });

  it('工作区内深路径按相对路径中段省略，工作区外路径只保留文件名', () => {
    expect(shortenPath('/repo/src/main/java/com/example/Codec.java', '/repo')).toBe('src/main/…/example/Codec.java');
    expect(shortenPath('/repo/src/app.ts', '/repo')).toBe('src/app.ts');
    expect(shortenPath('/data/assistant/files/c1/报告.md', '/repo')).toBe('报告.md');
    expect(summarizeCommand('grep -n foo src/\necho done')).toBe('grep -n foo src/');
    expect(
      summarizeCommand(
        'grep -n "reqid\\|reqId\\|ReqId\\|addHeaderDataFromInnerMap\\|innerKey->reqId" src/main/java/com/spdb/upfs/unionpay/',
      ),
    ).toBe('grep "reqid|reqId|ReqId|addHeade… · src/main/…/upfs/unionpay/');
    expect(summarizeCommand('mvn -pl codec-core test -Dtest=CompareCommandTest -DfailIfNoTests=false')).toBe(
      'mvn codec-core test · CompareCommandTest',
    );
    expect(summarizeCommand('pnpm --filter @aw/web exec vitest run apps/web/src/features/assistant/')).toBe(
      'pnpm vitest run apps/web/…/features/assistant/',
    );
    expect(summarizeCommand('git status --short --branch')).toBe('git status --short --branch');
  });

  it('用户自己的 MCP 工具显示为外部工具', () => {
    expect(describeTool(app('memory_create'), { scope: 'project', content: '交付用中文' })).toEqual({
      title: '保存助手记忆',
    });
    expect(describeTool('calendar_list_events', {}).title).toBe('使用外部工具');
  });
});
