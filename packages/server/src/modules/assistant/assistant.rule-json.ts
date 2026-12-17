import { AppError, checkEvidenceSchema, ErrorCode, type RuleIssue, type RuleReport, type RuleSpec } from '@aw/shared';
import { customType } from 'drizzle-orm/sqlite-core';
import type { z } from 'zod';

export function decodeEvidence(text: string | null) {
  if (!text) return;
  try {
    return checkEvidenceSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return;
  }
}

type Corrupt = { issue: RuleIssue };
/** 每列先独立解码，避免 ORM 在处理整页前因一条坏行中断。失效对象只保留字段与原因。 */
export function ruleJson<T extends RuleReport | RuleSpec>(field: RuleIssue['field'], schema: z.ZodType<T>) {
  const damaged = (reason: RuleIssue['reason']): Corrupt => ({ issue: { field, reason } });
  return customType<{ data: T | Corrupt; driverData: string }>({
    dataType: () => 'text',
    fromDriver(text) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return damaged('syntax');
      }
      // 最早的记录没有版本号，当前版本沿用原形。显式的未来版本不允许由 Zod 丢弃后继续执行。
      if (typeof raw === 'object' && raw !== null && 'version' in raw && raw.version !== 1) return damaged('version');
      const value = schema.safeParse(raw);
      if (!value.success)
        return damaged(
          value.error.issues.some((i) => i.code === 'invalid_value' || i.code === 'invalid_union')
            ? 'enum'
            : 'structure',
        );
      return value.data;
    },
    toDriver(value) {
      if ('issue' in value) throw corruptedRule();
      return JSON.stringify(schema.parse(value));
    },
  })(field);
}
export const corruptedRule = () =>
  new AppError(ErrorCode.AssistantRuleConflict, 'Rule data is unavailable. Edit the rule before enabling it.');
