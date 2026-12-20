import { describe, expect, it } from 'vitest';
import { formatManagedMcpCommand, parseManagedMcpCommand } from './managed-mcp-dialog.tsx';

describe('managed MCP command round-trip', () => {
  it('preserves arguments containing spaces across format and parse', () => {
    const command = ['node', '/Users/Jane Doe/mcp-server.mjs', '--root', '/tmp/my dir'];
    const formatted = formatManagedMcpCommand(command);
    expect(formatted).toContain('\n');
    expect(parseManagedMcpCommand(formatted)).toEqual(command);
  });

  it('preserves a single executable path containing spaces', () => {
    const command = ['/Applications/My Tool/mcp-server'];
    const formatted = formatManagedMcpCommand(command);
    expect(parseManagedMcpCommand(formatted)).toEqual(command);
  });

  it('keeps simple commands on one line and supports quoted single-line input', () => {
    const simple = ['npx', '-y', '@modelcontextprotocol/server-filesystem', '/tmp'];
    expect(formatManagedMcpCommand(simple)).toBe('npx -y @modelcontextprotocol/server-filesystem /tmp');
    expect(parseManagedMcpCommand('node "/Users/Jane Doe/mcp-server.mjs" --flag')).toEqual([
      'node',
      '/Users/Jane Doe/mcp-server.mjs',
      '--flag',
    ]);
  });
});
