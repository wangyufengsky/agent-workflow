import { describe, expect, it } from 'vitest';
import { OperationRisk } from '../enums/system.ts';
import {
  createManagedMcpServerOp,
  inputSharedSshOp,
  isSshOperation,
  OPERATION_CONTRACTS,
  setOpencodeHeadersOp,
  setStartupEnvironmentOp,
  updateManagedMcpServerOp,
  writeAssistantTerminalOp,
  writeSshTerminalOp,
} from './index.ts';

/** Input field names that carry a secret (D28): they must never reach the assistant's tool schema. */
const SECRET_FIELD = /password|token|secret|credential/i;

describe('操作清单的标注（M5-10）', () => {
  it('输入中含凭据字段的操作都把它们声明为 credentialFields，且只声明这些字段', () => {
    const declared = OPERATION_CONTRACTS.map((op) => [op.id, [...op.credentialFields].sort()]);
    const secrets = OPERATION_CONTRACTS.map((op) => [
      op.id,
      Object.keys(op.input.shape)
        .filter(
          (field) =>
            SECRET_FIELD.test(field) ||
            ((op.id === writeAssistantTerminalOp.id ||
              op.id === writeSshTerminalOp.id ||
              op.id === inputSharedSshOp.id) &&
              field === 'data') ||
            ((op.id === setStartupEnvironmentOp.id || op.id === setOpencodeHeadersOp.id) && field === 'items') ||
            ((op.id === createManagedMcpServerOp.id || op.id === updateManagedMcpServerOp.id) &&
              (field === 'env' || field === 'headers')),
        )
        .sort(),
    ]);
    expect(declared).toEqual(secrets);
  });

  it('删除、取消、合并、推送类操作与跳过检查、保存记忆、磁盘清理、重置主密码、工作区信任与释放、终端输入与关闭、撤销恢复与 MCP 授权是 critical（D27、D108、D116、D157、D167、D224）', () => {
    const critical = OPERATION_CONTRACTS.filter((op) => op.risk === OperationRisk.Critical).map((op) => op.id);
    expect(critical.sort()).toEqual(
      [
        'assistant.actBrowser',
        'assistant.changeHostSelection',
        'assistant.changeWorkspaceMcp',
        'assistant.closeTerminal',
        'assistant.deleteDevelopmentAgent',
        'assistant.redo',
        'assistant.releaseDevelopmentWorkspace',
        'assistant.trustDevelopmentProject',
        'assistant.undo',
        'assistant.writeTerminal',
        'assistant.confirm',
        'assistant.delete',
        'assistant.setPermissionMode',
        'tasks.setPermissionMode',
        'assistant.replyPermission',
        'batches.deliver',
        'browser.clearPersonalHistory',
        'credentials.resetMasterPassword',
        'databases.delete',
        'deckTemplates.delete',
        'decks.delete',
        'designs.delete',
        'git.createPullRequest',
        'git.deleteBranch',
        'git.merge',
        'git.push',
        'gitReviews.setPermissionMode',
        'inbox.resolve',
        'initiativeTemplates.delete',
        'initiatives.delete',
        'initiatives.deliverPhase',
        'knowledge.delete',
        'knowledge.setPermissionMode',
        'mcpServers.delete',
        'memory.create',
        'memory.delete',
        'projects.delete',
        'roles.delete',
        'schedules.delete',
        'skills.delete',
        'ssh.use_server',
        'ssh.exec',
        'ssh.edit_file',
        'ssh.saveText',
        'ssh.upload',
        'ssh.terminal_open',
        'ssh.terminal_write',
        'ssh.terminal_close',
        'ssh.controlShared',
        'ssh.inputShared',
        'ssh.transfer',
        'ssh.stop',
        'ssh.connect',
        'ssh.disconnect',
        'ssh.test',
        'ssh.remove',
        'ssh.openTerminal',
        'ssh.writeTerminal',
        'ssh.closeTerminal',
        'system.cleanStorage',
        'tasks.cancel',
        'tasks.delete',
        'tasks.deliver',
        'tasks.skipCheck',
        'workbench.deleteNote',
        'workbench.deleteReport',
        'workbench.deleteTemplate',
        'workbench.deleteTodo',
        'workflows.delete',
        'worktrees.prune',
      ].sort(),
    );
  });

  it('助手面板自己的操作不是助手工具：助手不能确认自己的调用（A-01）', () => {
    const own = OPERATION_CONTRACTS.filter((op) => op.id.startsWith('assistant.'));
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((op) => op.expose.assistant || op.expose.palette)).toEqual([]);
  });

  it('个人服务器配置与输入输出只能由用户操作', () => {
    const own = OPERATION_CONTRACTS.filter((op) => op.id.startsWith('ssh.') && !isSshOperation(op.id));
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((op) => op.expose.assistant || op.expose.palette)).toEqual([]);
  });

  it('操作 id 与 HTTP 路由各不相同', () => {
    const ids = OPERATION_CONTRACTS.map((op) => op.id);
    const routes = OPERATION_CONTRACTS.map((op) => `${op.http.method} ${op.http.path}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(routes).size).toBe(routes.length);
  });
});
