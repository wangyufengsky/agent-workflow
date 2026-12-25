import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  WORKBENCH_EXPORT_MAX_FILES,
  type WorkbenchExportFileDTO,
  type WorkbenchExportMarkdownResponse,
} from '@aw/shared';
import { isoWeekLabel } from './workbench.date.ts';
import type { WorkbenchRepo } from './workbench.repo.ts';

function slugify(name: string, fallback: string): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 48);
  return cleaned || fallback;
}

const yamlString = (value: string): string => JSON.stringify(value);

function collectAllExportFiles(repo: WorkbenchRepo): WorkbenchExportFileDTO[] {
  const files: WorkbenchExportFileDTO[] = [];

  for (const j of repo.listAllJournals()) {
    if (!j.content.trim()) continue;
    files.push({
      path: `journals/${j.date}.md`,
      content: `---\ntype: journal\ndate: ${j.date}\nsource: agent-workflow\n---\n\n${j.content.trim()}\n`,
    });
  }

  for (const r of repo.listAllReports()) {
    const folder = r.kind === 'weekly' ? 'reports/weekly' : r.kind === 'daily' ? 'reports/daily' : 'reports/custom';
    const stem =
      r.kind === 'weekly' ? `${isoWeekLabel(r.periodEnd)}-${r.id.slice(0, 6)}` : `${r.periodStart}-${r.id.slice(0, 6)}`;
    files.push({
      path: `${folder}/${stem}.md`,
      content: `---\ntype: report\nkind: ${r.kind}\nperiod_start: ${r.periodStart}\nperiod_end: ${r.periodEnd}\nstatus: ${r.status}\ntemplate: ${yamlString(r.templateName)}\nsource: agent-workflow\n---\n\n${r.content.trim()}\n`,
    });
  }

  for (const n of repo.listNotes()) {
    const slug = `${slugify(n.title, 'note')}-${n.id.slice(0, 6)}`;
    const tagList = n.tags.map(yamlString).join(', ');
    files.push({
      path: `notes/${slug}.md`,
      content: `---\ntype: note\ntitle: ${yamlString(n.title)}\nproject: ${yamlString(n.projectId ?? '')}\ntags: [${tagList}]\npinned: ${n.pinned}\nsource_type: ${n.sourceType}\nsource: agent-workflow\n---\n\n${n.content.trim()}\n`,
    });
  }

  const allTodos = repo.listTodos({});
  if (allTodos.length > 0) {
    const grouped = new Map<string, string[]>();
    for (const t of allTodos) {
      const list = grouped.get(t.date) ?? [];
      const mark = t.status === 'done' ? 'x' : ' ';
      list.push(`- [${mark}] ${t.title}`);
      grouped.set(t.date, list);
    }
    const body = [...grouped.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, lines]) => `## ${date}\n\n${lines.join('\n')}`)
      .join('\n\n');
    files.push({
      path: 'todos.md',
      content: `---\ntype: todos\nsource: agent-workflow\n---\n\n# 个人待办\n\n${body}\n`,
    });
  }

  return files;
}

export function buildExportFiles(repo: WorkbenchRepo): { files: WorkbenchExportFileDTO[]; truncated: boolean } {
  const files = collectAllExportFiles(repo);
  const truncated = files.length > WORKBENCH_EXPORT_MAX_FILES;
  return { files: files.slice(0, WORKBENCH_EXPORT_MAX_FILES), truncated };
}

export function writeExportFiles(
  repo: WorkbenchRepo,
  targetDir: string,
  overwrite: boolean,
): WorkbenchExportMarkdownResponse {
  const root = resolve(targetDir);
  const files = collectAllExportFiles(repo);
  const conflicts: string[] = [];

  for (const file of files) {
    const full = join(root, file.path);
    if (existsSync(full) && !overwrite) conflicts.push(file.path);
  }
  if (conflicts.length > 0) {
    return { written: [], conflicts, targetDir: root };
  }

  const written: string[] = [];
  for (const file of files) {
    const full = join(root, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content, 'utf8');
    written.push(file.path);
  }
  return { written, conflicts: [], targetDir: root };
}
