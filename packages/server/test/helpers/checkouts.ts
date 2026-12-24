import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DevelopmentRole, DevelopmentWorkspaceKind, openDevelopmentConversationOp, PermissionMode } from '@aw/shared';
import type { TestApp } from './app.ts';
import { addProject } from './tasks.ts';

/** 57C。同一仓库三份真实检出，HEAD、索引、工作目录与未跟踪文件各有独立标记。 */
export async function threeCheckouts(t: TestApp) {
  const { repo, project } = await addProject(t, { files: { 'marker.txt': 'BASE\n', 'AGENTS.md': 'BASE_RULES\n' } });
  await repo.git('config', 'user.name', 'aw-test');
  await repo.git('config', 'user.email', 'aw-test@example.com');
  async function isolated() {
    const { body } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Isolated,
      agentId: DevelopmentRole.Build,
      permissionMode: PermissionMode.Ask,
    });
    if (!body.workspace) throw new Error('Expected an isolated development workspace');
    return { ...body, workspace: body.workspace };
  }
  const wa = await isolated();
  const wb = await isolated();
  async function checkout(tag: string, directory: string) {
    const git = (...args: string[]) => repo.git('-C', directory, ...args);
    const write = (name: string, content: string) => writeFile(join(directory, name), content);
    await write('marker.txt', `${tag}_COMMIT\n`);
    await write('AGENTS.md', `${tag}_RULES\n`);
    await write(`${tag}_REV.txt`, 'version\n');
    await git('add', '-A');
    await git('commit', '-qm', `${tag}_REV`);
    await write('index.txt', `${tag}_STAGED\n`);
    await git('add', 'index.txt');
    await write('marker.txt', `${tag}_DIRTY\n`);
    await write(`${tag}_ONLY.txt`, 'local\n');
    async function snapshot() {
      return {
        head: await git('rev-parse', 'HEAD'),
        branch: await git('branch', '--show-current'),
        index: await git('ls-files', '--stage'),
        diff: await git('diff', '--binary'),
        status: await git('status', '--porcelain'),
        marker: await readFile(join(directory, 'marker.txt'), 'utf8'),
        untracked: await readFile(join(directory, `${tag}_ONLY.txt`), 'utf8'),
      };
    }
    return { git, write, directory, snapshot, initial: await snapshot() };
  }
  const main = await checkout('MAIN', repo.path);
  const a = await checkout('WA', wa.workspace.directory);
  const b = await checkout('WB', wb.workspace.directory);
  return { project, main, a: { ...a, ...wa }, b: { ...b, ...wb } };
}
