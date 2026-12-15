import type { AssistantTurnEvent, AutomationAction } from '@aw/shared';
import type { DispatchRecord } from './assistant.dispatch.ts';

// 所有自动工作共用发送入口。事件归属模块负责业务校验，不能自行请求模型。
export type AutomaticInput = { system: string; tools: string[]; atSend: () => Promise<Record<string, unknown>> };
export type WorkInvocation = {
  turnId: number;
  sourceSeq?: number;
  followUp?: import('@aw/shared').FollowUp;
  dispatch?: DispatchRecord | undefined;
};
export type AutomaticWork = {
  enabled(row: DispatchRecord): boolean;
  claim(row: DispatchRecord, turnId: number): void;
  prepare(row: DispatchRecord): AutomaticInput;
  submit(row: DispatchRecord): void;
  finish(row: DispatchRecord): void;
  turnEnded(id: string, turnId: number, reason: AssistantTurnEvent): void;
  blocks(id: string, turnId: number): boolean;
  userInput(id: string): string | undefined;
  currentState(id: string): string;
  summaryScope(id: string): unknown;
  change(id: string, action: AutomationAction): void;
  remove(id: string): void;
  archive(id: string): void;
  unavailable(id: string, problem: string): void;
  recover(): void;
};
