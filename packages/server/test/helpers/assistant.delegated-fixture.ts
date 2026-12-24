import { randomUUID } from 'node:crypto';
import {
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  delegateConversationOp,
  listConfirmationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  setConversationPermissionModeOp,
} from '@aw/shared';
import { expect } from 'vitest';
import type { script } from '../fakes/fake-opencode.ts';
import type { TestApp } from './app.ts';
import { addProject, createTask } from './tasks.ts';

/** 两个临时 Git 项目，主会话有完全访问权，子会话可选择同目录或隔离工作树。 */
export async function delegatedFixture(t: TestApp) {
  const projectId = (await addProject(t, { files: { 'src/unit.ts': 'export const n = 1;\n' } })).project.id;
  const other = (await addProject(t)).project.id;
  const parent = (
    await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Build,
    })
  ).body.id;
  await t.call(setConversationPermissionModeOp, { id: parent, permissionMode: PermissionMode.Full });
  async function delegate(actions: ReturnType<typeof script>, isolated = true) {
    await t.fake.settled();
    const start = t.fake.toolCalls.length;
    t.fake.enqueue(actions.text('已核实'));
    const job = await t.call(delegateConversationOp, {
      id: parent,
      requestId: randomUUID(),
      goal: '核对项目对象',
      expected: '给出依据',
      agentId: DevelopmentRole.Build,
      allowWrite: true,
      isolated,
    });
    expect(job.status).toBe(201);
    await t.fake.settled();
    const id = job.body.childId;
    return { id, calls: t.fake.toolCalls.slice(start), cards: (await t.call(listConfirmationsOp, { id })).body.items };
  }

  const draft = (id: string) => createTask(t, { projectId: id, workflow: 'bugfix', start: false });

  return { parent, projectId, other, delegate, draft };
}
export type DelegatedFixture = Awaited<ReturnType<typeof delegatedFixture>>;
