import {
  ruleCommandSchema,
  sessionRuleRunsInput,
  sessionRuleRunsResult,
  sessionRuleSchema,
  sessionRulesInput,
  sessionRulesResult,
} from '../contracts/api/session-rules.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const root = '/assistant/conversations/:id/rules';
export const sessionRulesOp = defineOperationContract({
  ...common,
  id: 'assistant.sessionRules',
  title: 'op.assistant.sessionRules',
  description: 'List the conversation rules and next checks',
  input: sessionRulesInput,
  output: sessionRulesResult,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/session-rules' },
});
export const sessionRuleRunsOp = defineOperationContract({
  ...common,
  id: 'assistant.sessionRuleRuns',
  title: 'op.assistant.sessionRuleRuns',
  description: 'List the checks and their evidence',
  input: sessionRuleRunsInput,
  output: sessionRuleRunsResult,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: root + '/:ruleId/runs' },
});
export const changeSessionRuleOp = defineOperationContract({
  ...common,
  id: 'assistant.changeSessionRule',
  title: 'op.assistant.changeSessionRule',
  description: 'Manage an independent check for this conversation',
  input: ruleCommandSchema,
  output: sessionRuleSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: root + '/change' },
});
export const sessionRulesOperations = [sessionRulesOp, sessionRuleRunsOp, changeSessionRuleOp] as const;
