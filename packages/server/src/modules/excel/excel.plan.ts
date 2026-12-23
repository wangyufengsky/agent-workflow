import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AppError,
  ErrorCode,
  type ExcelPlan,
  type ExcelScriptInput,
  type ExcelSummary,
  type ExcelTemplate,
  excelPlanSchema,
  OFFICE_ATTACHMENT_BYTES_MAX,
  type OfficeSource,
} from '@aw/shared';
import { excelInvalid } from '../office/index.ts';
import type { ExcelSkills } from '../skills/index.ts';

export const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
export type LocateExcel = (source: OfficeSource) => { name: string; path: string; structureOnly: boolean };

export async function resolvePlan(input: ExcelScriptInput, skills: ExcelSkills) {
  const { template, mode: _mode, plan_id: _id, ...definition } = input;
  if (!template) {
    const parsed = excelPlanSchema.safeParse(definition);
    if (!parsed.success)
      throw new AppError(
        ErrorCode.ValidationFailed,
        definition.script === undefined && definition.inputs && definition.output
          ? 'Missing script. No action ran. Resubmit this plan with script="function main(ctx){...}" even for preview. For Skill actions use ctx.result(actionId, alias, row, column) inside the loop over ctx.rows(alias), then ctx.set(alias, row, targetColumn, value). Use user_skill load for the fields. Do not use shell or file tools.'
          : 'Supply inputs, output and script, a template, or a preview plan_id',
        { issues: parsed.error.issues },
      );
    return { plan: parsed.data };
  }
  if (Object.keys(definition).length)
    throw excelInvalid('Template runs require bindings inside template and a new file name', 'template');
  const {
    identity,
    recipe: { version: _version, inputs, output, parameterTypes, actionVersions, ...recipe },
  } = await skills.template(template.skill);
  const params = template.params ?? {};
  if (
    Object.keys(params).length !== Object.keys(parameterTypes).length ||
    Object.entries(parameterTypes).some(([key, type]) => typeof params[key] !== type)
  ) {
    throw excelInvalid(`Expected template parameters: ${JSON.stringify(parameterTypes)}`, 'template.params');
  }
  const rebound: ExcelPlan['inputs'] = {};
  const headers: Record<string, string> = {};
  for (const [key, { headerHash, ...spec }] of Object.entries(inputs)) {
    const binding = template.bindings[key];
    if (!binding) throw excelInvalid(`Missing template binding: ${key}`, 'template.bindings');
    rebound[key] = { ...binding, ...spec };
    headers[key] = headerHash;
  }
  if (Object.keys(template.bindings).length !== Object.keys(inputs).length)
    throw excelInvalid('Unknown template binding', 'template.bindings');
  const parsed = excelPlanSchema.safeParse({
    ...recipe,
    params,
    inputs: rebound,
    // 覆盖授权只来自本次请求。手工编辑或导入模板中的旧选项也不能沿用。
    output: { ...output, file: template.file, overwrite: template.overwrite ?? false },
  });
  if (!parsed.success) throw excelInvalid('Invalid Excel template', 'template');
  return { plan: parsed.data, headers, actionVersions, identity };
}

export function reusableTemplate(
  plan: ExcelPlan,
  headers: Record<string, string>,
  actions: ExcelSummary['actions'],
): ExcelTemplate {
  const { inputs, output, params, ...rules } = plan;
  const parameterTypes: ExcelTemplate['parameterTypes'] = {};
  for (const [key, value] of Object.entries(params)) {
    const type = typeof value;
    if (type === 'number' || type === 'string' || type === 'boolean') parameterTypes[key] = type;
  }
  const actionVersions = Object.fromEntries(actions.map((a) => [a.id, a.version]));
  const { file: _file, ...destination } = output;
  const clean: ExcelTemplate['inputs'] = {};
  for (const [alias, { file: _path, attachment_id: _id, ...spec }] of Object.entries(inputs)) {
    const headerHash = headers[alias];
    if (headerHash === undefined) throw excelInvalid('Missing source header fingerprint');
    clean[alias] = { ...spec, headerHash };
  }
  return {
    version: 1,
    inputs: clean,
    output: { ...destination, overwrite: false },
    parameterTypes,
    actionVersions,
    ...rules,
  };
}

async function bytesOf(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > OFFICE_ATTACHMENT_BYTES_MAX)
    throw excelInvalid('Invalid Excel file size', 'inputs');
  return readFile(path);
}

/** 每个别名的工作副本绑定内容、可见性和来源。执行时重新核对归属及内容，避免预览后换表。 */
export async function snapshot(plan: ExcelPlan, resolve: LocateExcel, directory: string) {
  const seen = new Map<string, { copy: string; hash: string }>();
  const sources: Record<string, string> = {};
  const names: Record<string, string> = {};
  let structureOnly = false;
  const originals: Array<ReturnType<LocateExcel> & { source: OfficeSource; hash: string }> = [];
  for (const [key, spec] of Object.entries(plan.inputs)) {
    let source: OfficeSource;
    if (spec.attachment_id) source = { attachment_id: spec.attachment_id };
    else if (spec.file) source = { file: spec.file };
    else throw excelInvalid('An input file is required', 'inputs');
    const located = resolve(source);
    structureOnly ||= located.structureOnly;
    let item = seen.get(located.path);
    if (!item) {
      const bytes = await bytesOf(located.path);
      const copy = join(directory, `source-${seen.size}.xlsx`);
      await writeFile(copy, bytes, { flag: 'wx' });
      item = { copy, hash: digest(bytes) };
      seen.set(located.path, item);
    }
    sources[key] = item.copy;
    names[key] = located.name;
    originals.push({ source, ...located, hash: item.hash });
  }
  const inputHash = digest(JSON.stringify(originals));
  return {
    work: { plan, sources, directory, structureOnly },
    names,
    inputHash,
    async verify() {
      const verified = new Set<string>();
      for (const original of originals) {
        const current = resolve(original.source);
        if (
          original.name !== current.name ||
          original.path !== current.path ||
          original.structureOnly !== current.structureOnly ||
          (!verified.has(current.path) && original.hash !== digest(await bytesOf(current.path)))
        )
          throw excelInvalid('The workbook changed during execution. Preview again.', 'inputs');
        verified.add(current.path);
      }
    },
  };
}
