import {
  type AssistantConfirmationDTO,
  AssistantConfirmationStatus,
  actAssistantBrowserOp,
  assistantBrowserConfirmationSchema,
  assistantMemoryInputSchema,
  createAssistantMemoryOp,
  delegateConversationOp,
  isSshOperation,
  OPERATION_CONTRACTS,
  OperationRisk,
  SshState,
  saveWorkbenchReportDraftOp,
  sshResultSchema,
  sshUseServerOp,
  startGitReviewOp,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_BROWSER_COPY, CONFIRMATION_COPY as C, MEMORY_COPY } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { operationTitle } from '../../copy/operations.ts';
import { SSH_COPY } from '../../copy/ssh.ts';
import { GitInitSummary } from '../projects/git-init-summary.tsx';
import { gitInitPreviewQuery, projectsQuery } from '../projects/projects.queries.ts';
import { CommandProposal } from '../ssh/command-step.tsx';
import { ConfirmConnection } from '../ssh/confirm-connection.tsx';
import { FileSummary } from '../ssh/transfer.tsx';
import { taskDiffQuery } from '../tasks/tasks.queries.ts';
import { useCancelCall, useConfirmCall } from './assistant.queries.ts';
import styles from './cards.module.css';
import { collaborationsQuery } from './collaboration.queries.ts';
import { openCollaboration } from './collaboration-status.ts';
import { QuoteButton } from './conversation-references.tsx';
import { DelegationProposal } from './delegation-proposal.tsx';
import { GitProposal, gitConfirmationNote } from './git-proposal.tsx';
import { InputSummary } from './input-summary.tsx';
import { RequirementsImpact } from './requirements-impact.tsx';

/** Merging shows what would be merged (15 §4). */
function DeliveryImpact({ taskId }: { taskId: string }) {
  const diff = useQuery(taskDiffQuery(taskId)).data;
  if (diff === undefined) return null;
  // Binary files have no line counts.
  const sum = (key: 'additions' | 'deletions') => diff.files.reduce((n, f) => n + (f[key] ?? 0), 0);
  return <p className={styles.note}>{C.diffStat(diff.files.length, sum('additions'), sum('deletions'))}</p>;
}

/** 同一轮可以创建多个同名对象。委派沿用请求 ID，其他创建只认同一事务保存的关联。 */
function MissingReceipt({ confirmation }: { confirmation: AssistantConfirmationDTO }) {
  const navigate = useNavigate();
  const { operationId, conversationId, producedId } = confirmation;
  const delegation = operationId === delegateConversationOp.id;
  const kind = delegation ? 'delegation' : contractOf(operationId).produces?.kind;
  const id = delegation ? confirmation.id : producedId;
  const work = useQuery({ ...collaborationsQuery(conversationId), enabled: !!id });
  if (id) {
    if (work.isError) return <ErrorState error={work.error} onRetry={() => void work.refetch()} />;
    if (work.isPending) return <span className="hint">{COMMON_COPY.loading}</span>;
    const item = work.data.items.find((entry) => entry.kind === kind && entry.id === id);
    if (item && item.kind !== 'specialist')
      return (
        <div className="row wrap">
          <span>{C.created}</span>
          <Button
            size="sm"
            onClick={() => {
              openCollaboration(item);
              if (window.location.pathname !== ROUTES.home)
                void navigate({ to: ROUTES.home, search: { conversation: conversationId } });
            }}
          >
            {C.locate[item.kind]}
          </Button>
        </div>
      );
  }
  return (
    <p className={styles.outcome} role="status">
      <Icon name="alert" size="sm" />
      {producedId ? C.unavailable : C.unknown}
    </p>
  );
}

function Outcome({ confirmation }: { confirmation: AssistantConfirmationDTO }) {
  const { status, result } = confirmation;
  if (status === AssistantConfirmationStatus.Cancelled) return <p className={styles.note}>{C.cancelled}</p>;
  if (result === null) return <MissingReceipt confirmation={confirmation} />;
  if (result.ok) {
    if (isSshOperation(confirmation.operationId) && confirmation.operationId !== sshUseServerOp.id) {
      const receipt = sshResultSchema.parse(result.output);
      return (
        <div className={styles.outcome} data-tone={receipt.state === SshState.Completed ? 'ok' : 'danger'}>
          {SSH_COPY.receipt(receipt)}
          {'file' in receipt ? (
            <>
              <FileSummary file={receipt.file} kind={receipt.kind} />
              {receipt.error && <pre>{receipt.error}</pre>}
            </>
          ) : (
            'stderr' in receipt && receipt.stderr && <pre>{receipt.stderr}</pre>
          )}
        </div>
      );
    }
    return (
      <p className={styles.outcome} data-tone="ok">
        <Icon name="check" size="sm" />
        {confirmation.operationId === startGitReviewOp.id ? C.reviewStarted : C.done}
      </p>
    );
  }
  return (
    <p className={styles.outcome} data-tone="danger">
      <Icon name="alert" size="sm" />
      {C.failed} · {ERROR_COPY[result.error.code]} {C.retry}
    </p>
  );
}

function contractOf(operationId: string) {
  const contract = OPERATION_CONTRACTS.find((c) => c.id === operationId);
  // Confirmations are only created for registered operations.
  if (contract === undefined) throw new Error(`Unknown operation ${operationId}`);
  return contract;
}

function MemoryProposal({ input }: { input: Record<string, unknown> }) {
  const { projectId, content } = assistantMemoryInputSchema.parse(input);
  const projects = useQuery(projectsQuery);
  const project = projects.data?.find((item) => item.id === projectId);
  return (
    <dl className={styles.params}>
      <div className={styles.param}>
        <dt>{MEMORY_COPY.scope}</dt>
        <dd>{projectId === null ? MEMORY_COPY.personal : `${MEMORY_COPY.project} · ${project?.name ?? projectId}`}</dd>
      </div>
      <div className={styles.param}>
        <dt>{MEMORY_COPY.content}</dt>
        <dd className={styles.memoryContent}>{content}</dd>
      </div>
    </dl>
  );
}

function BrowserActionProposal({ input }: { input: Record<string, unknown> }) {
  const { page, target, fields, write } = assistantBrowserConfirmationSchema.parse(input);
  return (
    <div className={styles.note}>
      <p>
        {page} · {target}
      </p>
      {fields.length > 0 && <p>{fields.join('、')}</p>}
      <p>{write === undefined ? ASSISTANT_BROWSER_COPY.noWrite : `${write.method} ${write.path}`}</p>
    </div>
  );
}

/** A write or critical call of the assistant waiting for the user (15 §4): what it does, to what, in words. */
export function ConfirmationCard({ confirmation }: { confirmation: AssistantConfirmationDTO }) {
  const confirm = useConfirmCall();
  const cancel = useCancelCall();
  const pending = confirmation.status === AssistantConfirmationStatus.Pending;
  const critical = confirmation.risk === OperationRisk.Critical;
  const isBrowser = confirmation.operationId === actAssistantBrowserOp.id;
  const isMemory = confirmation.operationId === createAssistantMemoryOp.id;
  const isGit = !!confirmation.gitTarget || confirmation.operationId === startGitReviewOp.id;
  const title = operationTitle(confirmation.title);
  // 引用可读的操作目标。其余原始参数可能包含绝对路径、内部标识或浏览器输入。
  const { goal, requirement, question, name } = confirmation.input;
  const subject = [confirmation.input.title, goal, requirement, question, name].filter(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  );
  const busy = confirm.isPending || cancel.isPending;
  const taskId = confirmation.input.id;
  const repoPath = confirmation.input.repoPath;
  const gitInitPath =
    confirmation.operationId === 'projects.initGit' && typeof repoPath === 'string' ? repoPath : undefined;
  // Putting a directory under Git commits every file not ignored: as in the add-project form, it is confirmed only
  // once what the first commit takes is shown (D153).
  const gitInit = useQuery({
    ...gitInitPreviewQuery(gitInitPath ?? ''),
    enabled: pending && gitInitPath !== undefined,
  });
  const awaitsPreview = gitInitPath !== undefined && !gitInit.isSuccess;
  const remote = isSshOperation(confirmation.operationId);
  const joining =
    confirmation.operationId === sshUseServerOp.id ? sshUseServerOp.input.parse(confirmation.input) : undefined;
  const approve = () => confirm.mutate({ id: confirmation.id, alwaysAllow: false });
  if (confirmation.executing && !remote)
    return (
      <section className={styles.outcome} role="status" data-testid="confirmation-card">
        <span className="spin" aria-hidden="true" />
        {title} · {C.running}
      </section>
    );
  return (
    <section
      className={styles.card}
      data-tone={pending ? (critical ? 'critical' : 'wait') : undefined}
      aria-label={`${pending ? C.title : C.status[confirmation.status]}：${title}`}
      data-testid="confirmation-card"
    >
      <header className={styles.cardHead}>
        <span className={styles.tile} data-tone={critical ? 'danger' : 'accent'} aria-hidden="true">
          <Icon name={critical ? 'alert' : 'edit'} size="sm" />
        </span>
        <span className={styles.cardHeading}>
          {pending && <span className={styles.eyebrow}>{C.title}</span>}
          <span className={styles.cardTitle}>{title}</span>
        </span>
        <span className={styles.chip} data-status={confirmation.status}>
          {C.status[confirmation.status]}
        </span>
        <QuoteButton
          citation={{ kind: 'card', text: [title, C.status[confirmation.status], ...new Set(subject)].join(' · ') }}
        />
      </header>
      {joining?.profile ? (
        <p>{SSH_COPY.location(joining.profile)}</p>
      ) : remote ? (
        <CommandProposal confirmation={confirmation} />
      ) : isGit ? (
        <GitProposal confirmation={confirmation} operation={contractOf(confirmation.operationId)} />
      ) : isBrowser ? (
        <BrowserActionProposal input={confirmation.input} />
      ) : confirmation.operationId === delegateConversationOp.id ? (
        <DelegationProposal input={confirmation.input} />
      ) : isMemory ? (
        <MemoryProposal input={confirmation.input} />
      ) : (
        <InputSummary operation={contractOf(confirmation.operationId)} input={confirmation.input} />
      )}
      {pending && confirmation.operationId === 'tasks.reverifyRequirements' && (
        <RequirementsImpact input={confirmation.input} />
      )}
      {pending && confirmation.operationId === 'tasks.updateCheckCommand' && (
        <p className={styles.note}>
          {confirmation.input.updateProject === true ? C.checkWithProject : C.checkTaskOnly}
        </p>
      )}
      {pending && confirmation.operationId === 'tasks.deliver' && typeof taskId === 'string' && (
        <DeliveryImpact taskId={taskId} />
      )}
      {pending &&
        gitInitPath !== undefined &&
        (gitInit.isError ? (
          <ErrorState error={gitInit.error} onRetry={() => void gitInit.refetch()} />
        ) : (
          gitInit.data !== undefined && <GitInitSummary preview={gitInit.data} />
        ))}
      {remote && confirmation.executing ? (
        <p role="status">{C.running}</p>
      ) : pending ? (
        <>
          <p className={styles.note}>
            {joining
              ? SSH_COPY.joinNotice
              : isBrowser
                ? ASSISTANT_BROWSER_COPY.confirmation
                : isMemory
                  ? MEMORY_COPY.approval
                  : isGit && critical
                    ? gitConfirmationNote(confirmation)
                    : confirmation.operationId === saveWorkbenchReportDraftOp.id && critical
                      ? C.updateManualReport
                      : C.impact[confirmation.risk]}
          </p>
          <div className={styles.actions}>
            {joining ? (
              <ConfirmConnection {...joining} approve={approve} busy={busy} />
            ) : (
              <Button
                variant="primary"
                size="sm"
                pending={confirm.isPending && confirm.variables?.alwaysAllow === false}
                disabled={busy || awaitsPreview}
                onClick={approve}
              >
                {C.confirm}
              </Button>
            )}
            {confirmation.risk === OperationRisk.Write && (
              <Button
                size="sm"
                pending={confirm.isPending && confirm.variables?.alwaysAllow === true}
                disabled={busy || awaitsPreview}
                onClick={() => confirm.mutate({ id: confirmation.id, alwaysAllow: true })}
              >
                {C.confirmAlways}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              pending={cancel.isPending}
              disabled={busy}
              onClick={() => cancel.mutate(confirmation.id)}
            >
              {C.cancel}
            </Button>
          </div>
        </>
      ) : (
        <Outcome confirmation={confirmation} />
      )}
      {confirm.isError && <ErrorState error={confirm.error} />}
      {cancel.isError && <ErrorState error={cancel.error} />}
    </section>
  );
}
