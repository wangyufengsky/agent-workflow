import { randomUUID } from 'node:crypto';
import {
  AppError,
  type ConditionWaitInput,
  type ConditionWaitReason,
  conditionWaitMachine,
  ErrorCode,
  ConditionWaitEvent as Event,
  ServerEventType,
  ConditionWaitStatus as Status,
  transition,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { EventBus } from '../../core/event-bus.ts';
import { type ConditionAccess, readConditionFacts } from './assistant.condition-facts.ts';
import type { createAssistantRepo, OutboxMessage } from './assistant.repo.ts';
import { type ConditionWait, createConditionRepo } from './assistant.timers.repo.ts';

type Deps = Parameters<typeof readConditionFacts>[0] & { db: Db; unit: UnitOfWork; clock: Clock; events: EventBus };
type Handlers = ConditionAccess & {
  repo: ReturnType<typeof createAssistantRepo>;
  user: (id: string) => { text: string; seq: number } | undefined;
  changed: (id: string) => void;
  wake: (id: string) => void;
  withdrawn: (id: string) => void;
};

function forTask({ request }: ConditionWait, id: string) {
  return request.delivery?.taskId === id || request.regression?.taskId === id;
}

// 模型从当前发言提取具体要求。材料、回执、建议和否定语句本身不能授权接续。
function asksToWait(message: string) {
  const text = message.replace(/“[^”]*”|「[^」]*」|"[^"]*"|`[^`]*`/gu, ' ');
  if (
    /建议.*等|是否应该|不(?:要|用|需要|必)?等|别等|无需等|不要登记|\b(?:should|don['’]t wait|do not wait)\b/iu.test(
      text,
    )
  )
    return false;
  return (
    /(?:等|一旦|待).*(?:交付|合并|合入|回归|测试|通过|PR)/isu.test(text) ||
    /(?:交付|合并|合入|通过|全绿|(?:创建|发起|提交)\s*PR).*?(?:后|再|时|就)/isu.test(text) ||
    /\b(?:when|after|once|wait (?:until|for))\b.*\b(?:deliver\w*|merg\w*|regression|tests?|pass\w*)\b/isu.test(text)
  );
}

// 接续只排入原会话。等待期间由业务事件和截止时间驱动，不取得模型名额或工作区。
export function createConditionWaits(deps: Deps, handlers: Handlers) {
  const { db, unit, clock } = deps;
  const waits = createConditionRepo(db);
  const { repo, changed } = handlers;
  const facts = (w: ConditionWait) => readConditionFacts(deps, handlers, w.conversationId, w.request);
  const queued = (w: ConditionWait) =>
    repo.pendingMessages(w.conversationId).find((m) => m.kind === 'condition' && m.sourceId === w.id);

  function withdraw(w: ConditionWait) {
    const item = queued(w);
    if (!item) return;
    repo.acknowledgeMessages([item.id]);
    unit.afterCommit(() => handlers.withdrawn(w.conversationId));
  }
  function move(w: ConditionWait, event: Event, reason: ConditionWaitReason | null = null) {
    const next = waits.move(w, transition(conditionWaitMachine, w.status, event), reason);
    if (event !== Event.Accept && event !== Event.Resume) withdraw(w);
    changed(w.conversationId);
    return next;
  }
  function check(w: ConditionWait, enqueue: boolean) {
    if (w.status !== Status.Pending && w.status !== Status.Paused) return;
    if (w.expiresAt !== null && w.expiresAt <= clock.now()) {
      move(w, Event.Expire);
      return;
    }
    const result = facts(w);
    // 列表只读最近一次核实的进度。投递资格始终用原件重新判断。
    const { deliveryKey, slideTitle, deliveryMet, regressionMet } = result;
    if (
      deliveryKey !== w.progress.deliveryKey ||
      slideTitle !== w.progress.slideTitle ||
      deliveryMet !== w.progress.deliveryMet ||
      regressionMet !== w.progress.regressionMet
    ) {
      waits.progress(w.id, { deliveryKey, slideTitle, deliveryMet, regressionMet });
      // 一次功能测试会发布多条执行事件，只有进度或状态变化才通知卡片。
      if (!result.reason || w.status === Status.Paused) changed(w.conversationId);
    }
    if (w.status === Status.Paused) return;
    if (result.reason) {
      move(w, Event.Pause, result.reason);
      return;
    }
    if (!result.deliveryMet || !result.regressionMet) {
      withdraw(w);
      return;
    }
    if (enqueue && !queued(w)) {
      repo.enqueueMessage(w.conversationId, '', clock.now(), { kind: 'condition', sourceId: w.id });
      unit.afterCommit(() => handlers.wake(w.conversationId));
    }
    return result;
  }
  function refresh(w: ConditionWait) {
    unit.transact(() => check(w, true));
  }
  function refreshTask(id: string) {
    for (const w of waits.list(undefined, true)) if (forTask(w, id)) refresh(w);
  }
  deps.events.subscribe((event) => {
    switch (event.type) {
      case ServerEventType.TaskUpdated:
        return refreshTask(event.data.id);
      case ServerEventType.DeliveryUpdated:
      case ServerEventType.TaskDeleted:
      case ServerEventType.FunctionalTestUpdated:
        return refreshTask(event.data.taskId);
      case ServerEventType.DeckUpdated:
        for (const w of waits.list(undefined, true)) if (w.request.target?.deckId === event.data.deckId) refresh(w);
    }
  });
  return {
    list(id?: string) {
      const rows = waits.list(id);
      if (!rows.length) return [];
      const pending = new Set(
        repo
          .pendingMessages(id)
          .filter((m) => m.kind === 'condition')
          .map((m) => m.sourceId),
      );
      return rows.map(({ progress, ...row }) => ({ ...row, ...progress, queued: pending.has(row.id) }));
    },
    create(id: string, request: ConditionWaitInput) {
      const source = handlers.user(id);
      if (!source || !asksToWait(source.text))
        throw new AppError(ErrorCode.McpToolNotAllowed, 'The current user must explicitly ask to wait for the work');
      const expiresAt = request.until ? Date.parse(request.until) : null;
      const now = clock.now();
      if (expiresAt !== null && expiresAt <= now)
        throw new AppError(ErrorCode.ValidationFailed, 'Choose a future deadline');
      const old = waits.list(id).find((w) => w.sourceSeq === source.seq);
      if (old) throw new AppError(ErrorCode.ValidationFailed, 'One conditional wake-up per user request');
      const w: ConditionWait = {
        id: randomUUID(),
        conversationId: id,
        sourceSeq: source.seq,
        request,
        expiresAt,
        progress: { deliveryMet: false, regressionMet: false },
        status: Status.Pending,
        reason: null,
        createdAt: now,
      };
      unit.transact(() => {
        waits.insert(w);
        refresh(w);
      });
      const saved = waits.get(w.id);
      return {
        id: w.id,
        status: saved.status,
        reason: saved.reason,
        instruction:
          'End this turn. The app will wake this conversation once the conditions hold. Do not poll or create another wait.',
      };
    },
    update(id: string, action: 'pause' | 'resume' | 'cancel') {
      unit.transact(() => {
        const w = waits.get(id);
        if (action === 'resume') refresh(move(w, Event.Resume));
        else if (action === 'pause') move(w, Event.Pause, 'user');
        else move(w, Event.Cancel);
      });
    },
    refresh(id?: string) {
      for (const w of waits.list(id, true)) refresh(w);
    },
    expire(now: number) {
      for (const w of waits.due(now)) move(w, Event.Expire);
    },
    covers(id: string, taskId: string) {
      return waits.list(id, true).some((w) => forTask(w, taskId));
    },
    // 取得执行资格再核对。失效只撤回自己的唤醒，同批回执仍按原流程送达。
    prepare(pending: OutboxMessage[]) {
      return pending.flatMap((m) => {
        if (m.kind !== 'condition' || !m.sourceId) return [m];
        const wait = waits.get(m.sourceId);
        const result = unit.transact(() => check(wait, false));
        if (!result) return [];
        const text =
          '[One-time conditions met] Continue the original user request using current tools and permissions. Read the named evidence and target first. Apply normal approvals. Do not schedule another wake-up.\n' +
          JSON.stringify({ sourceSeq: wait.sourceSeq, ...wait.request, evidence: result.evidence });
        return [{ ...m, text }];
      });
    },
    valid(messages: OutboxMessage[]) {
      return messages.every((m) => {
        if (m.kind !== 'condition' || !m.sourceId) return true;
        const w = waits.get(m.sourceId);
        return queued(w)?.id === m.id && !!unit.transact(() => check(w, false));
      });
    },
    accept(messages: OutboxMessage[]) {
      for (const m of messages)
        if (m.kind === 'condition' && m.sourceId) {
          const w = waits.get(m.sourceId);
          if (w.status === Status.Pending) move(w, Event.Accept);
        }
    },
    stop(id: string, ids: number[]) {
      for (const m of repo.pendingMessages(id))
        if (m.kind === 'condition' && m.sourceId && ids.includes(m.id))
          move(waits.get(m.sourceId), Event.Pause, 'user');
    },
  };
}
export type ConditionWaits = ReturnType<typeof createConditionWaits>;
