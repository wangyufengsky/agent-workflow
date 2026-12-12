import { AppError, ErrorCode, type SkillIssue } from '@aw/shared';

export function invalidPackage(reason: SkillIssue['reason'], path: string, detail?: string) {
  return new AppError(
    ErrorCode.SkillInvalid,
    `Invalid skill package (${reason}): ${path}${detail ? ' - ' + detail : ''}`,
    { path, reason },
  );
}
