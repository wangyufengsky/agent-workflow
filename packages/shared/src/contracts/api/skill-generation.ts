import { z } from 'zod';
import { SKILL_PACKAGE_MAX_FILES } from './skills.ts';

// 生成请求只带用户选中的文本，限额独立于含二进制资源的导入包。
export const SKILL_GENERATION_REQUEST_MAX_BYTES = 64 * 1024 * 1024;

export const skillGenerationSchema = z.object({
  requestId: z.uuid(),
  materials: z.array(z.string().trim().min(1)).min(1),
  instruction: z.string().trim(),
});
export type SkillGenerationRequest = z.infer<typeof skillGenerationSchema>;
export const generatedSkillFilesSchema = z.object({
  files: z
    .array(z.object({ path: z.string().min(1), content: z.string() }))
    .min(1)
    .max(SKILL_PACKAGE_MAX_FILES),
});

// 预览与发给模型的材料使用相同规则。保留相对路径和示例中的变量引用。
export function skillMaterial(text: string) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi, '[private key]')
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*[^\r\n]*/gi, '[credentials]')
    .replace(
      /(["']?(?:\b[\w-]*[_-])?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|密码|口令|密钥|令牌)["']?\s*[:=]\s*)(?!\[redacted\])(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,;\s\]}]+)/gi,
      '$1[redacted]',
    )
    .replace(
      /\b(?:Bearer\s+[^\s,;]+|sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|AKIA[A-Z0-9]{16})/gi,
      '[credential]',
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1')
    .replace(/((?:https?|ssh):\/\/[^?\s#]+)[?#][^\s]+/gi, '$1')
    .replace(
      /(?:\/(?:Users|home|private|var|tmp|root|mnt|Volumes|opt|srv|data)\/|~\/|\b[a-z]:[\\/]|\\\\)[^\r\n`"'<>，。；]*/gi,
      '[local path]',
    );
}
