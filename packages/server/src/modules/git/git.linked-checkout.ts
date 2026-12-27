import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { host } from '../../core/platform.ts';

function marker(file: string) {
  if (!lstatSync(file).isFile()) return '';
  return readFileSync(file, 'utf8').trimEnd();
}

function directory(base: string, path: string) {
  return realpathSync.native(resolve(base, host.fromGitPath(path)));
}

function gitDirectory(root: string) {
  const path = join(root, '.git');
  if (lstatSync(path).isDirectory()) return realpathSync.native(path);
  const link = marker(path);
  return link.startsWith('gitdir: ') ? directory(root, link.slice('gitdir: '.length)) : undefined;
}

type ExpectedHead = { branch: string } | { detached: string | null };

function checkoutHead(directory: string): ExpectedHead | undefined {
  const head = marker(join(directory, 'HEAD'));
  const prefix = 'ref: refs/heads/';
  if (head.startsWith(prefix)) return { branch: head.slice(prefix.length) };
  if (/^(?:[\da-f]{40}|[\da-f]{64})$/.test(head)) return { detached: head };
}

function matchesHead(current: ExpectedHead | undefined, expected: ExpectedHead) {
  if (!current) return false;
  if ('branch' in expected) return 'branch' in current && current.branch === expected.branch;
  return 'detached' in current && (expected.detached === null || current.detached === expected.detached);
}

/** 在命令排队前同步记录当前分支或游离提交，不在目录队列外异步等待 Git。 */
export function readCheckoutHead(path: string) {
  try {
    const directory = gitDirectory(path);
    return directory ? checkoutHead(directory) : undefined;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    return undefined;
  }
}

/** 授权与启动前同步核对实际检出。分支允许正常前进，分离 HEAD 只认原提交。 */
export function matchesCheckoutHead(path: string, expected: ExpectedHead) {
  return matchesHead(readCheckoutHead(path), expected);
}

/**
 * 启动预览与报告就绪时、创建上下文与写入前都需要同步核对。切换分支或修改登记回链
 * 不会改变目录和 .git 的 inode。只接受原仓库下、双向关联当前路径的工作树。
 * 项目本身也可能是链接检出，登记路径可为绝对或相对路径。
 */
export function matchesLinkedCheckout(repository: string, path: string, expected?: ExpectedHead) {
  try {
    if (!lstatSync(join(path, '.git')).isFile()) return false;
    const source = gitDirectory(repository);
    const linked = gitDirectory(path);
    if (!source || !linked || source === linked) return false;
    const file = join(source, 'commondir');
    const linkedSource = lstatSync(file, { throwIfNoEntry: false });
    if (linkedSource && relative(join(repository, '.git'), directory(source, marker(join(source, 'gitdir')))) !== '')
      return false;
    const common = linkedSource ? directory(source, marker(file)) : source;
    if (relative(join(common, 'worktrees'), dirname(linked)) !== '') return false;
    if (relative(common, directory(linked, marker(join(linked, 'commondir')))) !== '') return false;
    if (relative(join(path, '.git'), directory(linked, marker(join(linked, 'gitdir')))) !== '') return false;
    // 会话查询可查看用户已切换的分支，写操作和固定版本仍须带上预期值。
    return !expected || matchesHead(checkoutHead(linked), expected);
  } catch (error) {
    // 删除、移动或丢失访问权限的检出无法证明仍是原登记。
    if (!(error instanceof Error && 'code' in error)) throw error;
    return false;
  }
}
