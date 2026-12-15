import { z } from 'zod';
import { conversationRef } from '../contracts/api/continuity.ts';
import {
  beginSessionContactSchema,
  grantSessionAccessSchema,
  proposeContactSchema,
  sessionAccessSchema,
  sessionContactSchema,
  sessionLinkSchema,
  sessionListSchema,
  sessionMessageSchema,
  sessionReplySchema,
  sessionRequestChange,
  sessionRequestDetail,
  sessionRequestRef,
  sessionRequestSummary,
  sessionWaitChange,
  sessionWaitInput,
  sessionWaitSchema,
} from '../contracts/api/session-exchange.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const root = '/assistant/conversations/:id/exchange/';
export const sessionAccessOp = defineOperationContract({
  ...common,
  id: 'assistant.sessionAccess',
  title: 'op.assistant.sessionAccess',
  description: 'List authorized conversation contacts',
  input: conversationRef,
  output: z.object({ items: z.array(sessionAccessSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: root + 'access' },
});
export const grantSessionAccessOp = defineOperationContract({
  ...common,
  id: 'assistant.grantSessionAccess',
  title: 'op.assistant.grantSessionAccess',
  description: 'Authorize a pinned set of contact, read and return scopes',
  input: grantSessionAccessSchema,
  output: sessionAccessSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'access', status: 201 },
});
export const revokeSessionAccessOp = defineOperationContract({
  ...common,
  id: 'assistant.revokeSessionAccess',
  title: 'op.assistant.revokeSessionAccess',
  description: 'Revoke access to a contact',
  input: conversationRef.extend({ grantId: z.string() }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'revoke', status: 204 },
});
export const beginSessionContactOp = defineOperationContract({
  ...common,
  id: 'assistant.beginSessionContact',
  title: 'op.assistant.beginSessionContact',
  description: 'Save an explicit scope and contact its pinned target atomically',
  input: beginSessionContactSchema,
  output: sessionRequestSummary,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'begin', status: 201 },
});
export const contactSessionOp = defineOperationContract({
  ...common,
  id: 'assistant.contactSession',
  title: 'op.assistant.contactSession',
  description: 'Send a request or notice to an authorized conversation',
  input: sessionContactSchema,
  output: sessionRequestSummary,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'requests', status: 201 },
});
export const proposeSessionContactOp = defineOperationContract({
  ...common,
  id: 'assistant.proposeSessionContact',
  title: 'op.assistant.proposeSessionContact',
  description: 'Review a new destination or material with the user',
  input: proposeContactSchema,
  output: sessionRequestSummary,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'proposal', status: 201 },
});
export const sessionRequestsOp = defineOperationContract({
  ...common,
  id: 'assistant.sessionRequests',
  title: 'op.assistant.sessionRequests',
  description: 'List independent conversation requests in both directions',
  input: conversationRef.extend({ before: z.coerce.number().int().positive().optional() }),
  output: sessionListSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: root + 'requests' },
});
export const sessionRequestOp = defineOperationContract({
  ...common,
  id: 'assistant.sessionRequest',
  title: 'op.assistant.sessionRequest',
  description: 'Show one request and its messages',
  input: sessionRequestRef,
  output: sessionRequestDetail,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: root + 'requests/:requestId' },
});
export const replySessionOp = defineOperationContract({
  ...common,
  id: 'assistant.replySession',
  title: 'op.assistant.replySession',
  description: 'Respond to the latest message in a request',
  input: sessionReplySchema,
  output: sessionMessageSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: root + 'reply', status: 201 },
});
export const changeSessionRequestOp = defineOperationContract({
  ...common,
  id: 'assistant.changeSessionRequest',
  title: 'op.assistant.changeSessionRequest',
  description: 'Cancel one request or allow one more turn',
  input: sessionRequestChange,
  output: sessionRequestSummary,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + 'requests/:requestId/manage' },
});
export const readSessionSourceOp = defineOperationContract({
  ...common,
  id: 'assistant.readSessionSource',
  title: 'op.assistant.readSessionSource',
  description: 'Recheck access before displaying a shared source',
  input: sessionLinkSchema,
  output: z.object({
    text: z.string(),
    commit: z.string(),
    seq: z.int().optional(),
    path: z.string().optional(),
    start: z.int().positive().optional(),
    end: z.int().positive().optional(),
    next: z.int().positive().nullable().optional(),
  }),
  risk: OperationRisk.Read,
  http: { method: 'POST', path: root + 'source' },
});
export const waitForSessionOp = defineOperationContract({
  ...common,
  id: 'assistant.waitForSession',
  title: 'op.assistant.waitForSession',
  description: 'Wait for replies or a specified time without consuming a slot',
  input: sessionWaitInput,
  output: sessionWaitSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: root + 'wait', status: 201 },
});
export const changeSessionWaitOp = defineOperationContract({
  ...common,
  id: 'assistant.changeSessionWait',
  title: 'op.assistant.changeSessionWait',
  description: 'Cancel or end only the current wait',
  input: sessionWaitChange,
  output: sessionWaitSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: root + 'wait/manage' },
});
export const sessionExchangeOperations = [
  sessionAccessOp,
  grantSessionAccessOp,
  revokeSessionAccessOp,
  contactSessionOp,
  beginSessionContactOp,
  proposeSessionContactOp,
  sessionRequestsOp,
  sessionRequestOp,
  replySessionOp,
  changeSessionRequestOp,
  readSessionSourceOp,
  waitForSessionOp,
  changeSessionWaitOp,
] as const;
