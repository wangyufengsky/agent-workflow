import {
  changeSessionRuleOp,
  proposeSessionContactOp,
  replySessionOp,
  ruleCommandSchema,
  ruleReportSchema,
  ruleSpecSchema,
  SessionWaitMode,
  sessionContactArgs,
  sessionReplyArgs,
  sessionWaitArgs,
  AssistantToolName as Tool,
} from '@aw/shared';
import { z } from 'zod';
import type { Confirmations } from './assistant.confirmations.ts';
import type { SessionRules } from './assistant.rules.ts';
import type { AssistantService } from './assistant.service.ts';
import { digest, sessionDenied } from './assistant.session-access.ts';
import { ruleReceipt } from './assistant.session-checks.ts';
import { inspectArgs } from './assistant.session-files.ts';
import type { SessionExchange } from './assistant.sessions.ts';
import { waitAction } from './assistant.task-wait.ts';
import type { AssistantTool, AssistantToolContext } from './assistant.tools.ts';

export function checkedInvocation(assistant: AssistantService, ctx: AssistantToolContext, tool: string) {
  const { id, opencodeSessionId } = ctx.conversation;
  if (!opencodeSessionId || !ctx.callId) throw sessionDenied();
  const invocation = assistant.invocation(id, opencodeSessionId);
  if (!invocation) throw sessionDenied();
  return { id, clientKey: digest([id, opencodeSessionId, ctx.callId, tool]), invocation };
}
const contactArgs = sessionContactArgs.extend({
  grantId: sessionContactArgs.shape.grantId.optional(),
  project: z.string().trim().min(1).max(160).optional(),
  target: z.string().trim().min(1).max(160).optional(),
  material: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .optional()
    .describe(
      'Omit for questions. Only for extra content the user explicitly asked to forward. Always requires confirmation.',
    ),
});
const manage = z.strictObject({
  action: z.enum(['list', 'create', 'edit', 'pause', 'resume', 'delete']),
  ruleId: z.string().optional(),
  revision: z.int().positive().optional(),
  spec: ruleSpecSchema.optional(),
  before: z.int().positive().optional(),
});
const wait = z.strictObject({
  mode: z.enum(['check_task', 'remind_user', 'resume', SessionWaitMode.Any, SessionWaitMode.All]),
  ...waitAction.shape,
  ...sessionWaitArgs.omit({ mode: true }).shape,
});
const checkWork = z.strictObject({ action: z.enum(['check', 'save']) });
const cancelWork = z.strictObject({ kind: z.enum(['request', 'wait']), id: z.string().min(1) });

export function sessionTools(
  assistant: AssistantService,
  exchange: SessionExchange,
  confirmations: Confirmations,
  rules: SessionRules,
): AssistantTool[] {
  return [
    {
      name: Tool.ManageSchedule,
      changesState: (input) => input.action !== 'list',
      description:
        'List or propose an independent check here, separate from waiting or workflows. Propose once with {action:"create", spec:{title, instruction, frequency, changesOnly, stopWhen}}. Omit stopWhen if unspecified. Use frequency:{kind:"interval", minutes}, once (at ISO with offset or delaySeconds), daily or weekly (local HH:MM, weekdays 0..6). Optional spec.endAt (epoch ms) and spec.maxRuns. Manage by ruleId and revision, edit with spec. For a reminder or a local query set spec.local to reminder, clock, git or recent (project tasks). Only git supports a local stopWhen: clean or dirty. Omit local for anything requiring a specific target. Builds, services and individual tasks need a user-confirmed check. Ask for missing details, never guess addresses or CI status. A proposal is inactive until approved.',
      invalidInputHint:
        'For create or edit, place title, instruction, frequency, changesOnly and any stopWhen inside spec. Use spec.frequency.kind and spec.frequency.minutes for an interval. Keep action and any ruleId and revision outside spec. Correct the request once using the tool schema.',
      input: manage,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ManageSchedule);
        if (invocation.dispatch) throw sessionDenied();
        const { action, before, ...args } = manage.parse(input);
        if (action === 'list') {
          const page = rules.view.forPage(id, before);
          return {
            next: page.next,
            items: page.items.map(ruleReceipt),
          };
        }
        return confirmations.dispatch(
          id,
          changeSessionRuleOp.id,
          ruleCommandSchema.parse({ action, id, clientKey, ...args }),
          undefined,
          clientKey,
        );
      },
    },
    {
      name: Tool.ReportSchedule,
      description:
        'Only for the current scheduled check. Record the exact runId, revision, disposition, summary and specific evidence. Satisfied requires an explicit stop condition. End the turn after this call.',
      input: ruleReportSchema,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ReportSchedule);
        return rules.report(id, invocation, clientKey, ruleReportSchema.parse(input));
      },
    },
    {
      name: Tool.CancelSessionWork,
      description:
        'Cancel a request sent by this conversation, or cancel its own active wait, by exact ID. Does not cancel an independent rule.',
      input: cancelWork,
      handler(input, ctx) {
        const { id, invocation } = checkedInvocation(assistant, ctx, Tool.CancelSessionWork);
        if (invocation.dispatch) throw sessionDenied();
        const args = cancelWork.parse(input);
        return {
          id: args.id,
          status:
            args.kind === 'wait'
              ? exchange.waits.change(id, args.id, 'cancel').status
              : exchange.cancelOwned(id, args.id),
        };
      },
    },
    {
      name: Tool.SessionTargets,
      description:
        'List authorized destinations by grantId. A null targetId opens a new read-only investigation. Clarify ambiguous matches.',
      input: z.strictObject({}),
      handler(_, { conversation }) {
        return {
          items: exchange
            .targets(conversation.id, conversation.opencodeSessionId)
            .filter((item) => item.available)
            .map(({ id, projectId, projectName, targetId, displayName }) => ({
              grantId: id,
              projectId,
              projectName,
              targetId,
              displayName: displayName ?? targetId?.slice(0, 8) ?? 'new',
              role: 'readonly',
              busy: targetId ? assistant.get(targetId).busy : false,
            })),
        };
      },
    },
    {
      name: Tool.ContactSession,
      description:
        'Ask only for requested facts via goal and expected. Every listed destination uses grantId alone, without project or target. An unlisted project and optional target need approval. previousId follows up a request. No secrets. notice=true needs no reply. Receipts are not answers.',
      input: contactArgs,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ContactSession);
        const { grantId, project, target, material, ...args } = contactArgs.parse(input);
        if (!grantId || material) {
          if (invocation.dispatch) throw sessionDenied();
          const item = grantId ? exchange.access.list(id).find((g) => g.id === grantId && g.available) : undefined;
          if ((grantId && !item) || (!item && !project)) throw sessionDenied();
          return confirmations.dispatch(
            id,
            proposeSessionContactOp.id,
            {
              id,
              clientKey,
              project: item?.projectName ?? project,
              selection: !item && project ? exchange.selectDestination(id, project, target) : undefined,
              grantId,
              target: item ? (item.displayName ?? item.targetId?.slice(0, 8)) : target,
              material,
              ...args,
            },
            undefined,
            clientKey,
          );
        }
        if (project || target) throw sessionDenied();
        const row = exchange.contact({ id, clientKey, grantId, ...args }, invocation);
        return {
          requestId: row.id,
          targetId: row.targetId,
          status: row.status,
          projectName: row.projectName,
          commit: row.commit,
        };
      },
    },
    {
      name: Tool.ReplySession,
      description:
        'Reply to the exact replyTo message ID supplied in one request. Use clarify for a question, supplement for clarification, answer for the single final conclusion, or decline. Share only allowed facts and note unverified points.',
      input: sessionReplyArgs,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ReplySession);
        const args = { id, clientKey, ...sessionReplyArgs.parse(input) };
        if (!invocation.dispatch) return confirmations.dispatch(id, replySessionOp.id, args, undefined, clientKey);
        const row = exchange.reply(args, invocation);
        return { id: row.id, requestId: row.requestId, kind: row.kind, received: true };
      },
    },
    {
      name: Tool.CheckWork,
      input: checkWork,
      description:
        'Only for a user-approved follow-up. Check the exact bound build, service or project task once. No address or arguments can change the target. Save a single JSON receipt only after verified success and explicit approval.',
      changesState: (input) => input.action === 'save',
      handler(input, ctx) {
        const { id, invocation } = checkedInvocation(assistant, ctx, Tool.CheckWork);
        return exchange.checks.run(id, invocation, checkWork.parse(input).action, ctx.signal);
      },
    },
    {
      name: Tool.SessionWait,
      description:
        'One reply summary: all waits for every result, any for the first answer. delaySeconds/at is an optional deadline for replies, required for timers. check_task reads project taskId (key/UUID) with check limits, remind_user only notifies, resume keeps the plan.',
      input: wait,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.SessionWait);
        // 目标和次数只属于首次登记。续等沿用已批准的计划，工具参数不能改写它。
        const { mode, taskId, maxChecks, repeatAfterSeconds, ...args } = wait.parse(input);
        const entry = exchange.waits.register(
          {
            id,
            clientKey,
            ...args,
            mode: mode === SessionWaitMode.Any || mode === SessionWaitMode.All ? mode : SessionWaitMode.Time,
            ...((mode === 'remind_user' || mode === 'check_task') && {
              onWake: mode,
              taskId,
              maxChecks,
              repeatAfterSeconds,
            }),
          },
          invocation,
        );
        return {
          waitId: entry.id,
          status: entry.status,
          deadlineAt: entry.deadlineAt,
          instruction: 'End your turn now.',
        };
      },
    },
    {
      name: Tool.InspectSession,
      description:
        'Inspect by requestId (default detail). During a directory investigation, detail gives the authorized roots and commit. List notifications with action list and pass next as before. Use each available requestId and its returned action, detail for the message or material with next as offset. Only for explicitly shared directories use directory or search with path, literal query for search, next as offset, then read with path, start (1-based), lines, next as start. Each investigation action requires requestId. Read-only, fixed commit. Never poll.',
      input: inspectArgs,
      handler(input, ctx) {
        const { id, invocation } = checkedInvocation(assistant, ctx, Tool.InspectSession);
        return exchange.inspect(id, invocation, inspectArgs.parse(input));
      },
    },
  ];
}
