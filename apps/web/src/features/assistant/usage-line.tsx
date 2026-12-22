import {
  type AssistantTurnDTO,
  AssistantTurnEvent,
  AssistantTurnStatus,
  type AssistantUsageDTO,
  getAssistantContextOp,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Elapsed } from '../../components/elapsed.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_USAGE_COPY as C } from '../../copy/assistant.ts';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { CONTEXT_COPY } from '../../copy/context.ts';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { PERMISSIONS_COPY } from '../../copy/permissions.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { ContextDrawer } from '../context/context-drawer.tsx';
import styles from './assistant.module.css';
import { contextUsage } from './context-usage.ts';
import { useCompact } from './workspace-context.tsx';

/** 首轮返回前没有可靠的用量，保留上下文入口并说明原因。 */
export function EmptyUsage() {
  const id = useId();
  return (
    <div className={styles.usage}>
      <button
        type="button"
        className={styles.footIcon}
        aria-label={S.context}
        aria-disabled="true"
        aria-describedby={id}
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none">
          <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="2" strokeDasharray="3 2" />
        </svg>
      </button>
      <span id={id} role="tooltip">
        {S.context} · {CONTEXT_COPY.unknown}
      </span>
    </div>
  );
}

/** 「最近一轮 · 已完成 · 输入 … · 输出 … tokens」: the turn's line without its time. */
function turnLine(turn: AssistantTurnDTO): string {
  const status =
    turn.endReason === AssistantTurnEvent.BackendRestart
      ? C.stoppedByRestart
      : turn.endReason === AssistantTurnEvent.RuntimeLost
        ? C.stoppedByRuntime
        : C.status[turn.status];
  return `${turn.status === AssistantTurnStatus.Running ? C.current : C.latest} · ${status} · ${C.tokens(turn.tokensInput, turn.tokensOutput)}`;
}

/**
 * 三个聊天入口共用的「助手用量」按钮（15 §6.2、36 §3）：只展示模型实际报告的用量，缺失与中断都有明确标签；悬停看最近一轮的一句
 * 摘要，点开在浮层里看完整三行。还没有用量记录时不显示。
 */
export function UsageButton({ usage, conversationId }: { usage: AssistantUsageDTO; conversationId: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const compact = useCompact();
  const turn = usage.latest;
  const context = useQuery({
    queryKey: ['context', 'assistant', conversationId],
    queryFn: () => callOperation(getAssistantContextOp, { id: conversationId }),
    enabled: turn !== null && turn.status !== AssistantTurnStatus.Running,
  });
  if (turn === null || usage.recordedFrom === null) return null;
  const { used, limit, percent, estimated } = contextUsage(context.data);
  const showPercent = percent !== null && (estimated || percent >= 70);
  const level = percent === null ? 'normal' : percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'normal';
  const tip = [
    estimated ? CONTEXT_COPY.afterCompaction : S.context,
    percent !== null && `${percent}%`,
    used != null && S.used(used),
    !!limit && S.capacity(limit),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <div className={styles.usage}>
        <button
          type="button"
          className={showPercent ? styles.usageChip : styles.footIcon}
          data-level={level}
          popoverTarget={id}
          aria-label={C.label}
          aria-describedby={`${id}-tip`}
        >
          {percent === null ? (
            <Icon name="gauge" size="sm" />
          ) : (
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" strokeWidth="3">
              <circle cx="10" cy="10" r="8" stroke="var(--line-2)" />
              <circle
                cx="10"
                cy="10"
                r="8"
                stroke="currentColor"
                pathLength="100"
                strokeDasharray={`${Math.min(100, percent)} 100`}
                transform="rotate(-90 10 10)"
              />
            </svg>
          )}
          {showPercent && (
            <span>
              {estimated && '≈'}
              {percent}%
            </span>
          )}
        </button>
        <span id={`${id}-tip`} role="tooltip">
          {tip}
          <br />
          {turnLine(turn)}
        </span>
      </div>
      <div id={id} popover="auto" role="dialog" aria-label={C.label} className={styles.usagePop}>
        {context.isError && <ErrorState error={context.error} onRetry={() => void context.refetch()} />}
        <div className={styles.usageMeter}>
          <div className={styles.usageMeterHead}>
            <span className={styles.usageMeterLabel}>{estimated ? CONTEXT_COPY.afterCompaction : S.context}</span>
            {percent !== null && used != null && limit ? (
              <span className={styles.usageMeterPct} data-level={level}>
                {estimated && '≈'}
                {percent}%
              </span>
            ) : (
              <span className={styles.usageMeterUnknown}>{CONTEXT_COPY.unknown}</span>
            )}
          </div>
          {percent !== null && used != null && limit && (
            <>
              <div className={styles.usageMeterBar} aria-hidden="true">
                <span
                  className={styles.usageMeterFill}
                  data-level={level}
                  style={{ width: `${Math.min(100, percent)}%` }}
                />
              </div>
              <div className={styles.usageMeterMeta}>
                {S.used(used)} / {S.capacity(limit)}
              </div>
            </>
          )}
        </div>
        <div className={styles.usageDetails}>
          <div className={styles.usageRow}>
            {turnLine(turn)} · {C.elapsed}{' '}
            {turn.status === AssistantTurnStatus.Running ? (
              <Elapsed since={turn.startedAt} />
            ) : turn.elapsedMs === null ? (
              C.unknownElapsed
            ) : (
              C.duration(turn.elapsedMs)
            )}
          </div>
          <div className={styles.usageRow} title={C.since(usage.recordedFrom)}>
            {C.total(usage.tokensInput, usage.tokensOutput, usage.unknownTurns)} · {C.recordedSince(usage.recordedFrom)}
          </div>
          {turn.agent && (
            <details className={styles.usageAgent}>
              <summary>
                {D.agent(turn.agent)} · {D.tools}
              </summary>
              <div className={styles.usageAgentMeta}>
                {D.names[turn.agent.role]} · {turn.permissionMode && PERMISSIONS_COPY[turn.permissionMode].name}
              </div>
              <code className={styles.usageAgentTools}>{turn.agent.tools.join(', ')}</code>
            </details>
          )}
          <div className={styles.usageMetaRow}>
            {turn.model && <span>{[turn.model, turn.variant].filter(Boolean).join(' · ')}</span>}
            <span>{C.limit(turn.timeoutMs)}</span>
          </div>
        </div>
        <div className={styles.usageActions}>
          <button
            type="button"
            className="btn sm secondary"
            onClick={() => {
              document.getElementById(id)?.hidePopover();
              setOpen(true);
            }}
          >
            <Icon name="layers" size="sm" />
            {CONTEXT_COPY.open}
          </button>
          <button
            type="button"
            className="btn sm ghost"
            disabled={compact.isPending || turn.status === AssistantTurnStatus.Running}
            onClick={() => compact.mutate(conversationId)}
          >
            <Icon name="archive" size="sm" />
            {DEV_COPY.compact}
          </button>
        </div>
        {compact.isError && <ErrorState error={compact.error} />}
        {compact.isSuccess && (
          <span className={styles.usageStatus} role="status">
            {DEV_COPY.compacted}
          </span>
        )}
      </div>
      <ContextDrawer source="assistant" id={conversationId} open={open} onOpenChange={setOpen} />
    </>
  );
}
