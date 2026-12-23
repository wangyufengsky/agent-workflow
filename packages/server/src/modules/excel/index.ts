import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  ErrorCode,
  EXCEL_SCRIPT,
  type ExcelProgress,
  type ExcelReceipt,
  type ExcelScriptInput,
  type ExcelScriptOutput,
  type ExcelSummary,
  type OfficeLossItem,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import {
  EXCEL_OUTPUT_FILE,
  type ExcelEvaluation,
  type ExcelSelection,
  type ExcelWork,
  excelInvalid,
  type Office,
} from '../office/index.ts';
import type { ExcelSkills } from '../skills/index.ts';
import { digest, type LocateExcel, resolvePlan, reusableTemplate, snapshot } from './excel.plan.ts';

type ExcelContext = {
  owner: string;
  skills: ExcelSkills;
  locate: LocateExcel;
  checkOutput?: (name: string) => void;
  progress: (progress: ExcelProgress | undefined) => void;
  publish: (
    staged: string,
    name: string,
    receipt: ExcelReceipt,
    lost: OfficeLossItem[],
  ) => Promise<{ file: string; version_id?: string }>;
};

type BoundAction = Awaited<ReturnType<ExcelSkills['action']>>;
type Preview = { owner: string; fingerprint: string; input: ExcelScriptInput; expires: number };

async function runActions(
  context: ExcelContext,
  { work, names }: Awaited<ReturnType<typeof snapshot>>,
  selection: ExcelSelection,
  bound: BoundAction[],
  fingerprint: string,
) {
  const { progress } = context;
  for (const [i, action] of work.plan.actions.entries()) {
    const handler = bound[i];
    const range = selection.inputs.find((input) => input.source === action.source);
    const batches = selection.batches[action.id];
    if (!handler || !range || !batches) throw excelInvalid('Invalid Skill action binding', 'actions');
    const count = batches.reduce((n, b) => n + b.count, 0);
    const update = (processed: number) =>
      progress({ phase: 'action', rows: range.rows, processed, total: count, skill: action.skill });
    update(0);
    const mapping = action.targets
      ? Object.entries(action.targets)
          .map(([target, deps]) => `${deps.join('+')} → ${target}`)
          .join(', ')
      : [...work.plan.output.writeColumns, ...work.plan.output.addSheets].join(', ');
    const base = selection.inputs.find((item) => item.source === work.plan.output.base);
    const scope = [
      JSON.stringify(names[action.source]),
      JSON.stringify(range.sheet),
      action.columns.join(', '),
      `${range.firstRow}–${range.lastRow} 行（含 ${range.hidden} 个隐藏行）`,
      work.plan.output.file,
      mapping,
      ...(base?.occupied && work.plan.output.overwrite
        ? [`允许覆盖副本，目标范围含 ${base.occupied} 个非空单元格`]
        : []),
    ].join(' · ');
    await handler.execute({
      batches,
      scope,
      digest: fingerprint,
      progress: update,
      stopOnError: work.plan.onRowError === 'stop',
    });
  }
}

function summary(
  work: ExcelWork,
  selection: ExcelSelection,
  bound: BoundAction[],
  elapsedMs: number,
  result?: ExcelEvaluation,
): ExcelSummary {
  const actions = work.plan.actions.map((action, i) => {
    const handler = bound[i];
    if (!handler) throw excelInvalid('Missing action binding');
    const rows = selection.inputs.find((item) => item.source === action.source)?.rows ?? 0;
    const batches = selection.batches[action.id] ?? [];
    const records = batches.reduce((n, b) => n + b.count, 0);
    return {
      id: action.id,
      skill: action.skill,
      version: handler.version,
      records,
      batches: batches.length,
      missing: rows * (action.unit === 'cell' ? action.columns.length : 1) - records,
      errors: result?.errors[action.id] ?? 0,
    };
  });
  return {
    inputs: selection.inputs,
    actions,
    structureOnly: work.structureOnly,
    elapsedMs,
    written: result?.written ?? 0,
    counts: result?.counts ?? [],
    issues: result?.issues ?? 0,
    issueSamples: result?.issueSamples ?? [],
    addedSheets: result?.addedSheets ?? [],
  };
}

export function createExcelScripts(office: Office, clock: Clock) {
  const previews = new Map<string, Preview>();
  const active = new Set<string>();

  function remember(preview: Preview) {
    const id = randomUUID();
    for (const [key, entry] of previews) {
      if (entry.expires <= clock.now() || previews.size >= EXCEL_SCRIPT.maxPlans) previews.delete(key);
    }
    previews.set(id, preview);
    return id;
  }

  function previous(input: ExcelScriptInput, owner: string) {
    if (!input.plan_id) return;
    const plan = previews.get(input.plan_id);
    if (!plan || plan.owner !== owner || plan.expires <= clock.now())
      throw excelInvalid('Preview expired or unavailable. Preview again.', 'plan_id');
    // 模型可能原样复述预览中的模板或其他参数。逐项验证，始终只执行保存的计划。
    const { mode, plan_id, ...repeated } = input;
    if (mode !== 'run' || !isDeepStrictEqual({ ...plan.input, ...repeated }, plan.input))
      throw excelInvalid(
        `Preview parameters cannot change. Submit exactly ${JSON.stringify({ mode: 'run', plan_id })} or preview a new plan.`,
        'plan_id',
      );
    previews.delete(input.plan_id);
    return plan;
  }

  async function execute(
    input: ExcelScriptInput,
    context: ExcelContext,
    directory: string,
  ): Promise<ExcelScriptOutput> {
    const { owner, skills, locate, progress } = context;
    const { signal } = skills;
    const start = clock.now();
    const saved = previous(input, owner);
    const definition = saved?.input ?? input;
    const preview = input.mode === 'preview';
    const { plan, headers, actionVersions, identity } = await resolvePlan(definition, skills);
    context.checkOutput?.(plan.output.file);
    const bound = await Promise.all(plan.actions.map((action) => skills.action(action, plan.params)));
    if (
      actionVersions &&
      (Object.keys(actionVersions).length !== bound.length ||
        plan.actions.some((a, i) => bound[i]?.version !== actionVersions[a.id]))
    ) {
      throw excelInvalid(
        'A required Skill version changed. Review the action before saving an updated template.',
        'template',
      );
    }
    const original = await snapshot(plan, locate, directory);
    const { work, inputHash, verify } = original;
    const fingerprint = digest(JSON.stringify({ plan, inputHash, bound, identity }));
    if (saved && saved.fingerprint !== fingerprint)
      throw excelInvalid('Inputs, action versions or template changed. Preview again.', 'plan_id');
    progress({ phase: 'reading', rows: 0, processed: 0, total: 0 });
    const selection = await office.selectExcel(work, signal);
    if (headers && Object.entries(headers).some(([name, hash]) => selection.headers[name] !== hash))
      throw excelInvalid('Column headers differ from the saved template. Check the selected sheet.', 'template');
    const rows = selection.inputs.reduce((n, entry) => n + entry.rows, 0);
    const receipt = (message: string) => {
      const plan_id = remember({
        owner,
        fingerprint,
        input: definition,
        expires: clock.now() + EXCEL_SCRIPT.planTtlMs,
      });
      return { plan_id, next: `${message} To execute, submit exactly ${JSON.stringify({ mode: 'run', plan_id })}` };
    };
    if (preview && bound.length) {
      return {
        ...summary(work, selection, bound, clock.now() - start),
        status: 'prepared',
        ...receipt('Range, dependencies and first request checked. No external actions ran.'),
        lost: [],
      };
    }
    if (bound.length) await runActions(context, original, selection, bound, fingerprint);
    progress({ phase: 'checking', rows, processed: 0, total: 0 });
    const result = await office.evaluateExcel(work, selection, preview, signal);
    const info = summary(work, selection, bound, clock.now() - start, result);
    const output = { ...info, lost: result.lost, ...(work.structureOnly ? {} : { samples: result.samples }) };
    if (preview)
      return {
        ...output,
        status: 'preview',
        ...receipt('Verified a temporary copy only.'),
      };
    await verify();
    signal.throwIfAborted();
    progress({ phase: 'publishing', rows, processed: info.written, total: info.written });
    const published = await context.publish(
      join(directory, EXCEL_OUTPUT_FILE),
      plan.output.file,
      {
        ...info,
        template: reusableTemplate(plan, selection.headers, info.actions),
        scriptHash: digest(plan.script),
        inputHash,
        createdAt: clock.now(),
      },
      result.lost,
    );
    return {
      ...output,
      ...published,
      status: result.issues ? 'with_issues' : 'completed',
      next: 'Published and verified by reopening the workbook. Report the file, counts, issues and losses now. Do not run another script to verify or infer extra statistics.',
    };
  }

  return {
    async run(input: ExcelScriptInput, context: ExcelContext) {
      const { owner } = context;
      if (active.has(owner)) throw excelInvalid('An Excel operation is already running in this session');
      active.add(owner);
      try {
        const dir = await mkdtemp(join(tmpdir(), 'aw-excel-'));
        try {
          return await execute(input, context, dir);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } catch (error) {
        if (context.skills.signal.aborted) throw new AppError(ErrorCode.McpToolNotAllowed, 'Excel operation cancelled');
        if (error instanceof AppError) throw error;
        throw excelInvalid('Excel operation failed. Check the workbook and resource limits.');
      } finally {
        active.delete(owner);
        context.progress(undefined);
      }
    },
  };
}
export type ExcelScripts = ReturnType<typeof createExcelScripts>;
