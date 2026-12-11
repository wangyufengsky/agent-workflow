import { type ComparisonReport, ReplayDisposition, type TaskDetailDTO, type TransactionRow } from '@aw/shared';
import { COMPARISON_REPLAY_COPY as R } from '../../copy/comparison-replay.ts';
import { SYSTEM_COMPARISON_COPY as C } from '../../copy/system-comparison.ts';
import { COMPARISON_COPY } from '../../copy/tasks.ts';

function sources(entries: TransactionRow['evidence']) {
  return entries.map(({ side, path, line }) => `- ${C.sides[side]} · ${path}:${line}`).join('\n');
}

export function comparisonMarkdown(task: TaskDetailDTO, report: ComparisonReport): string {
  const blocks = [
    `# ${C.report} · ${task.key}`,
    `${COMPARISON_COPY.newSystem} · ${task.project.name} · ${task.git.baseCommit ?? task.git.baseBranch}`,
  ];
  if (task.comparison) {
    const { oldProject, oldCommit, oldRef } = task.comparison;
    blocks.push(`${COMPARISON_COPY.oldSystem} · ${oldProject.name} · ${oldCommit ?? oldRef}`);
  }
  if (task.comparisonSourceReport) {
    blocks.push(
      `${R.sourceReport} · ${task.comparisonSourceReport.taskId}`,
      R.staticCommit(task.comparisonSourceReport.staticCommit),
    );
  }
  blocks.push(C.scope(report.rows.length, report.totalRows));
  if (task.result?.summary) blocks.push(task.result.summary);
  if (report.gaps.length) blocks.push(`## ${C.gaps}`, report.gaps.map((gap) => `- ${gap}`).join('\n'));
  for (const { row, transaction, verdict, evidenceType, reason, expectedBy, rule, evidence } of report.rows) {
    blocks.push(
      `## ${row}. ${transaction.oldId ?? C.missing} → ${transaction.newId ?? C.missing}`,
      [C.mapping[transaction.status], C.verdicts[verdict], C.evidenceTypes[evidenceType]].join(' · '),
      `### ${C.mappingEvidence}`,
      sources(transaction.evidence),
      `### ${C.rule}`,
      rule.comparison,
      sources(rule.evidence),
      `### ${C.reason}`,
      reason,
    );
    if (expectedBy) blocks.push(`${C.basis[expectedBy.kind]} · ${expectedBy.reference}`);
    blocks.push(sources(evidence));
  }
  blocks.push(`## ${R.heading}`);
  const replay = task.comparisonReplayReport;
  if (replay && replay.evidence.length > 0) {
    for (const scene of replay.evidence) {
      blocks.push(`### ${scene.title} · v${scene.version}`);
      // 缩进代码块保留原始字段与多行值，避免输出中的反引号截断文档。
      blocks.push(JSON.stringify(scene, null, 2).replace(/^/gm, '    '));
      for (const item of replay.dispositions.filter(({ sceneId }) => sceneId === scene.id)) {
        blocks.push(
          `${item.path} · ${item.decision === ReplayDisposition.Accepted ? R.accepted : R.fix} · ${item.reason}`,
        );
      }
    }
  } else blocks.push(R.notRun);
  return `${blocks.join('\n\n')}\n`;
}
