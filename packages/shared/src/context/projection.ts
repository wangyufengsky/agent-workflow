export {
  actionReceipts,
  authoredText,
  checkpoint,
  closed,
  closedThrough,
  prefixDigest,
  receipt,
  revision,
  startsWork,
  textFragments,
  toolOutcome,
  unconfirmedWrite,
  verifyPrefix,
  visibleText,
  writeAction,
} from './checkpoint.ts';
export { publicText, sensitiveContext } from './evidence.ts';
export { CHECKPOINT_VERSION } from './limits.ts';

export {
  billedStep,
  EMERGENCY_RATIO,
  FORCE_RATIO,
  inputBand,
  RECOVERY_RATIO,
  type UsageSample,
  WARM_RATIO,
  windowMargin,
} from './thresholds.ts';

import type { Messages } from './messages.ts';

type Part = Messages[number]['parts'][number];

// 老快照可能保留了折叠读取的回执。仅用于展示当时的引用。
function readPath(part: Part, messageId: string): string | undefined {
  if (
    part.type !== 'tool' ||
    part.tool !== 'read' ||
    part.messageID !== messageId ||
    !part.callID ||
    !part.id ||
    part.state.status !== 'completed' ||
    Object.keys(part.metadata ?? {}).length
  )
    return undefined;
  const { state } = part;
  const { loaded, display } = state.metadata;
  if (Object.keys(state.metadata).some((key) => !['loaded', 'display', 'preview', 'truncated'].includes(key)))
    return undefined;
  if (
    !Array.isArray(loaded) ||
    loaded.length ||
    typeof display !== 'object' ||
    display === null ||
    !('type' in display) ||
    display.type !== 'file' ||
    !('path' in display) ||
    typeof display.path !== 'string' ||
    typeof state.output !== 'string' ||
    state.attachments?.length ||
    state.time.compacted !== undefined ||
    state.output.includes('<system-reminder>') ||
    /(?:^|[/\\])(?:agents\.md|claude\.md|context\.md|copilot-instructions\.md)$/i.test(display.path)
  )
    return undefined;
  return display.path;
}

export function referenceText(part: Part, messageId: string, recallTool: string | undefined): string | undefined {
  const path = readPath(part, messageId);
  return path && recallTool
    ? `[AW read messageId=${messageId} partId=${part.id} path=${path} → ${recallTool}]`
    : undefined;
}

/** 从旧到新只释放超出预算的字节，保留最新工具批次及其中的兄弟调用。 */
export {
  bytes,
  DEFAULT_BYTES_PER_TOKEN,
  historyBytes,
  historySize,
  modelInputBudget,
  SOFT_BUDGET_RATIO,
  SUMMARY_LABEL,
} from './budget.ts';

export { activeWindow, hasModelContent, MESSAGE_ABORTED_ERROR, type Messages } from './messages.ts';
