import { ErrorCode, type PermissionRule, Platform } from '@aw/shared';
import { expect, it } from 'vitest';
import { host as platform } from '../../core/platform.ts';
import { matchesTool, reconcilePermissions, sessionPermissions } from './opencode.permission-rules.ts';

const base: PermissionRule[] = [{ permission: 'bash', pattern: '*', action: 'ask' }];
const deny: PermissionRule = { permission: 'websearch', pattern: '*', action: 'deny' };
const ask: PermissionRule = { ...deny, action: 'ask' };
const allow: PermissionRule = { ...deny, action: 'allow' };
const host = async () => [{ ...allow, permission: '*' }];

it('旧会话只恢复最后一组离线权限，并保留宿主的通配符与参数例外', async () => {
  const applied = [...base, deny, ...base, deny];
  const restricted = { ...deny, pattern: 'private*' };
  const defaults = async () => [allow, { ...ask, permission: 'web*' }, restricted];
  expect(await reconcilePermissions(base, true, { applied, metadata: {} }, defaults)).toBeUndefined();
  const next = await reconcilePermissions(base, false, { applied, metadata: {} }, defaults);
  expect(next?.permission).toEqual([...base, ask, restricted]);
  if (!next?.metadata) throw new Error('Missing policy metadata');
  expect(
    await reconcilePermissions(
      base,
      false,
      { applied: [...applied, ...next.permission], metadata: next.metadata },
      defaults,
    ),
  ).toBeUndefined();
});

it('离线前已有的会话询问、参数限制及无关元数据在恢复后仍然有效', async () => {
  const restricted = { ...deny, pattern: 'secret*' };
  const applied = [...base, ask, restricted];
  const next = await reconcilePermissions(base, true, { applied, metadata: { other: 'keep' } }, host);
  expect(next?.permission).toEqual([...base, deny]);
  if (!next?.metadata) throw new Error('Missing policy metadata');
  const restored = await reconcilePermissions(
    base,
    false,
    { applied: [...applied, ...next.permission], metadata: next.metadata },
    host,
  );
  expect(restored?.metadata).toMatchObject({ other: 'keep' });
  expect(restored?.permission).toEqual([...base, ask, restricted]);
});

it('已有角色拒绝时不追加规则，无法读取角色时禁止猜测授权', async () => {
  const role = [{ ...deny, permission: '*' }];
  expect(sessionPermissions(role, true)).toEqual(role);
  await expect(
    reconcilePermissions(base, false, { applied: [...base, deny], metadata: {} }, async () => undefined),
  ).rejects.toMatchObject({ code: ErrorCode.AssistantAgentUnavailable });
});

it('工具权限与宿主一致，路径 glob 的大小写及扩展语法不影响服务前缀', () => {
  expect(matchesTool('REPORTS_*', 'reports_view')).toBe(platform.os === Platform.Win32);
  expect(matchesTool('reports_?i*w', 'reports_view')).toBe(true);
  expect(matchesTool('reports_?i*w', 'reports_new')).toBe(false);
  expect(matchesTool('reports_*', 'reports')).toBe(false);
  expect(matchesTool('reports_*', 'reports_extra_view')).toBe(true);
  expect(matchesTool('reports_[ab]', 'reports_a')).toBe(false);
});
