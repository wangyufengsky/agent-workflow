import { createConversationOp, listConversationsOp, type TranscriptPage, whisperOp } from '@aw/shared';
import { expect, it } from 'vitest';
import { replyOf, startAssistantEvaluation } from './assistant-evaluation.ts';

it('@live 桌宠碎碎念与 desktop 来源真实助手对话', async () => {
  const run = await startAssistantEvaluation('companion');
  const { t } = run;
  try {
    const whisper = await t.call(whisperOp, {});
    expect(whisper.status).toBe(200);
    expect(whisper.body.text.length).toBeGreaterThan(0);
    expect((await t.call(listConversationsOp, {})).body.items).toEqual([]);
    run.facts.whisperChars = whisper.body.text.length;

    const { body: conversation } = await t.call(createConversationOp, {});
    // 独立生成与工作会话分别核对。空闲通知可能早于本轮的正文事件。
    const turn = await run.turn(
      conversation.id,
      'desktop',
      '这是桌宠连接测试，请只回复：桌宠对话已连通。不需要调用工具。',
      { context: { page: 'desktop', params: {} } },
    );
    expect(turn.reply).toContain('桌宠对话已连通');
    expect(turn.tools).toEqual([]);
    const transcript = await t.request({
      method: 'GET',
      url: `/assistant/conversations/${conversation.id}/transcript`,
    });
    expect(transcript.statusCode).toBe(200);
    const { entries } = transcript.json<TranscriptPage>();
    expect(entries.some((entry) => entry.kind === 'error')).toBe(false);
    expect(replyOf(entries)).toBe(turn.reply);
    run.facts.desktopTextPieces = entries.filter((entry) => entry.kind === 'text').length;
  } finally {
    await run.close();
  }
}, 180_000);
