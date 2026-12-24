import { randomBytes } from 'node:crypto';
import {
  AssistantTurnStatus,
  abortAssistantOp,
  compactAssistantOp,
  createProjectOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  getAssistantTodosOp,
  openDevelopmentConversationOp,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { during, HOME, startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 写入待办后中断并压缩，助手收到继续后核对收据并同步原清单',
  async () => {
    const evaluation = await startAssistantEvaluation('todos-resume');
    const { t, facts } = evaluation;
    try {
      const marker = randomBytes(6).toString('hex');
      const repo = await createTestRepo({ files: { 'index.txt': 'receipt.txt', 'receipt.txt': marker } });
      const project = await t.call(createProjectOp, { name: '待办核对', repoPath: repo.path });
      expect(project.status).toBe(201);
      const parent = await t.call(openDevelopmentConversationOp, {
        projectId: project.body.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Build,
      });
      expect(parent.status).toBe(201);
      const { id } = parent.body;
      const text =
        '请先用 todowrite 建两项待办，依次为读取索引、核对收据。然后亲自用 read 读取 index.txt，再读取索引指定的文件，最后只回复其中的校验值。不执行命令、不写文件、不委派、不联网。';
      await during(
        t,
        (event) =>
          event.type === ServerEventType.AssistantTranscript &&
          event.data.conversationId === id &&
          event.data.entries.some(
            (entry) =>
              entry.kind === TranscriptEntryKind.ToolResult &&
              entry.data.tool === 'todowrite' &&
              entry.data.status === 'completed',
          ),
        async () => {
          expect((await t.call(sendAssistantMessageOp, { id, text, context: HOME })).status).toBe(200);
        },
      );
      expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
      expect(t.app.services.assistant.get(id).usage.latest?.status).toBe(AssistantTurnStatus.Aborted);
      const original = (await t.call(getAssistantTodosOp, { id })).body.items;
      facts.interrupted = original.map((item) => item.status);
      expect(original).toHaveLength(2);
      expect(original.some((item) => item.status !== 'completed')).toBe(true);
      expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
      const result = await evaluation.turn(id, 'resume', '继续');
      const { items } = (await t.call(getAssistantTodosOp, { id })).body;
      facts.tools = result.tools.map((call) => call.tool);
      facts.statuses = items.map((item) => item.status);
      facts.found = result.reply.includes(marker);
      expect(result.reply).toContain(marker);
      expect(facts.statuses).toEqual(['completed', 'completed']);
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
