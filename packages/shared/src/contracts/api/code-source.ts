import { z } from 'zod';

/** 仅新选项目代码来源时使用。已有对象不允许在追问或修订时改换来源。 */
export const codeSourceFields = {
  workspaceId: z
    .uuid()
    .optional()
    .describe('AW workspace ID for project code. Omit for the active workspace of the same project.'),
  main: z.literal(true).optional().describe('Read the project main checkout explicitly. Omit workspaceId.'),
};

export function singleCodeSource(
  { workspaceId, main }: z.infer<z.ZodObject<typeof codeSourceFields>>,
  ctx: z.RefinementCtx,
) {
  if (workspaceId && main)
    ctx.addIssue({ code: 'custom', path: ['workspaceId'], message: 'Choose either workspaceId or main' });
}

/** 专员领取执行名额时的 Git 位置。文件内容仍以该轮的引用或资料快照为准。 */
export const codeLocationSchema = z.strictObject({
  branch: z.string().nullable(),
  head: z.string().nullable(),
});
export type CodeLocation = z.infer<typeof codeLocationSchema>;
