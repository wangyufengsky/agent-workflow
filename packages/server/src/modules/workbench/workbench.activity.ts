import { existsSync } from 'node:fs';
import {
  type ProjectDTO,
  WORKBENCH_ACTIVITY_MAX_ITEMS,
  type WorkbenchActivityItemDTO,
  WorkbenchActivityKind,
  type WorkbenchActivityResponse,
} from '@aw/shared';
import { sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import type { Logger } from '../../core/logger.ts';
import { runGit } from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { formatDateInTz, formatTimeInTz, periodBoundsMs } from './workbench.date.ts';
import type { WorkbenchRepo } from './workbench.repo.ts';

type ActivityDeps = {
  db: Db;
  repo: WorkbenchRepo;
  projects: ProjectsService;
  settings: SettingsService;
  timeZone: string;
  log: Logger;
};

async function readRepoOwnEmail(repoPath: string, fallback: string | null): Promise<string | null> {
  if (fallback) return fallback.toLowerCase();
  try {
    const res = await runGit(['config', '--get', 'user.email'], { cwd: repoPath, okExitCodes: [0, 1] });
    const email = res.stdout.trim();
    return email ? email.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function readProjectCommits(
  repoPath: string,
  projectId: string,
  projectName: string,
  startMs: number,
  endMs: number,
  ownEmail: string | null,
  timeZone: string,
  log: Logger,
): Promise<{ items: WorkbenchActivityItemDTO[]; truncated: boolean }> {
  if (!ownEmail || !existsSync(repoPath)) return { items: [], truncated: false };
  try {
    const since = new Date(startMs).toISOString();
    const until = new Date(endMs).toISOString();
    const res = await runGit(
      [
        'log',
        `--since=${since}`,
        `--until=${until}`,
        '--no-merges',
        '--fixed-strings',
        '--regexp-ignore-case',
        `--author=<${ownEmail}>`,
        // 与 --since/--until 使用相同的提交时间。amend、拣选等会保留更早的作者时间。
        '--format=%H%x1f%ae%x1f%ct%x1f%s',
        '--shortstat',
        '-n',
        '101',
      ],
      { cwd: repoPath, okExitCodes: [0, 128] },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return { items: [], truncated: false };
    const lines = res.stdout.split('\n');
    const items: WorkbenchActivityItemDTO[] = [];
    let pending: { sha: string; email: string; at: number; subject: string } | null = null;
    const flush = (stat: string) => {
      if (!pending) return;
      if (ownEmail && pending.email.toLowerCase() !== ownEmail) {
        pending = null;
        return;
      }
      const shortSha = pending.sha.slice(0, 7);
      items.push({
        key: `commit:${projectId}:${shortSha}`,
        kind: WorkbenchActivityKind.Commit,
        at: pending.at,
        date: formatDateInTz(pending.at, timeZone),
        time: formatTimeInTz(pending.at, timeZone),
        projectId,
        projectName,
        ref: shortSha,
        title: pending.subject,
        summary: stat ? `提交 ${shortSha} · ${stat.trim()}` : `提交 ${shortSha}`,
        excluded: false,
      });
      pending = null;
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.includes('\x1f')) {
        flush('');
        const [sha, email, atSec, subject] = line.split('\x1f');
        if (!sha || !atSec) continue;
        pending = {
          sha,
          email: email ?? '',
          at: Number(atSec) * 1000,
          subject: subject ?? '(no message)',
        };
      } else if (pending) {
        flush(line);
      }
    }
    flush('');
    return { items: items.slice(0, 100), truncated: items.length > 100 };
  } catch (err) {
    log.warn({ err, projectId }, 'workbench git log skipped');
    return { items: [], truncated: false };
  }
}

export function createWorkbenchActivity(deps: ActivityDeps) {
  // 同一天的本地保存和服务事件会同时刷新视图。只共享正在读取的相同 Git 范围，
  // 完成即释放。本地事实每次重读，报告取证和显式活动查询不复用展示请求。
  const pending = new Map<string, ReturnType<typeof readCommits>>();
  async function readCommits(projects: ProjectDTO[], startMs: number, endMs: number, email: string | null) {
    const results = [];
    // 一次启动所有项目会阻塞其他请求。分批时仍按原顺序合并同一时刻的提交。
    const batchSize = 4;
    for (let i = 0; i < projects.length; i += batchSize) {
      const batch = await Promise.all(
        projects.slice(i, i + batchSize).map(async (p) => {
          const ownEmail = await readRepoOwnEmail(p.repoPath, email);
          return readProjectCommits(p.repoPath, p.id, p.name, startMs, endMs, ownEmail, deps.timeZone, deps.log);
        }),
      );
      results.push(...batch);
    }
    return results;
  }

  return async function aggregateActivity(input: {
    dayView?: boolean;
    from: string;
    to: string;
    projectIds?: string[];
    includeExcluded?: boolean;
  }): Promise<WorkbenchActivityResponse> {
    const { from, to, includeExcluded = true } = input;
    const { startMs, endMs } = periodBoundsMs(from, to, deps.timeZone);
    const projectIds = input.projectIds?.length ? [...new Set(input.projectIds)] : null;
    const projectFilter = projectIds ? new Set(projectIds) : null;
    const projectClause = projectIds
      ? sql` AND project_id IN (${sql.join(
          projectIds.map((id) => sql`${id}`),
          sql`, `,
        )})`
      : sql``;
    const projectList = deps.projects.list().filter((p) => !projectFilter || projectFilter.has(p.id));
    const projectNames = new Map(projectList.map((p) => [p.id, p.name]));

    const excluded = new Set<string>();
    for (const j of deps.repo.listJournalsInRange(from, to)) {
      for (const k of j.excludedActivityKeys) excluded.add(k);
    }

    let sourceTruncated = false;
    const take = <T>(rows: T[], cap: number): T[] => {
      if (rows.length > cap) {
        sourceTruncated = true;
        return rows.slice(0, cap);
      }
      return rows;
    };

    const items: WorkbenchActivityItemDTO[] = [];
    const pushItem = (item: Omit<WorkbenchActivityItemDTO, 'excluded'>) => {
      if (projectFilter && item.projectId && !projectFilter.has(item.projectId)) return;
      if (projectFilter && !item.projectId) return;
      const isEx = excluded.has(item.key);
      if (isEx && !includeExcluded) return;
      items.push({ ...item, excluded: isEx });
    };

    // 1. Tasks
    const taskRows = deps.db.all<{
      id: string;
      key: string;
      projectId: string;
      title: string;
      status: string;
      updatedAt: number;
    }>(sql`
      SELECT id, key, project_id AS projectId, title, status, updated_at AS updatedAt
      FROM tasks
      WHERE archived_at IS NULL AND updated_at >= ${startMs} AND updated_at <= ${endMs}${projectClause}
      ORDER BY updated_at DESC
      LIMIT 101
    `);
    for (const t of take(taskRows, 100)) {
      pushItem({
        key: `task:${t.id}`,
        kind: WorkbenchActivityKind.Task,
        at: t.updatedAt,
        date: formatDateInTz(t.updatedAt, deps.timeZone),
        time: formatTimeInTz(t.updatedAt, deps.timeZone),
        projectId: t.projectId,
        projectName: projectNames.get(t.projectId) ?? null,
        ref: t.key,
        title: `${t.key} ${t.title}`,
        summary: `状态：${t.status}`,
        status: t.status,
      });
    }

    // 2. Git reviews
    const reviewRows = deps.db.all<{
      id: string;
      projectId: string;
      label: string;
      target: string;
      summary: string | null;
      createdAt: number;
      finishedAt: number | null;
    }>(sql`
      SELECT id, project_id AS projectId, label, target, summary, created_at AS createdAt, finished_at AS finishedAt
      FROM git_reviews
      WHERE COALESCE(finished_at, created_at) >= ${startMs} AND COALESCE(finished_at, created_at) <= ${endMs}${projectClause}
      ORDER BY COALESCE(finished_at, created_at) DESC
      LIMIT 51
    `);
    for (const r of take(reviewRows, 50)) {
      const at = r.finishedAt ?? r.createdAt;
      pushItem({
        key: `review:${r.id}`,
        kind: WorkbenchActivityKind.Review,
        at,
        date: formatDateInTz(at, deps.timeZone),
        time: formatTimeInTz(at, deps.timeZone),
        projectId: r.projectId,
        projectName: projectNames.get(r.projectId) ?? null,
        ref: r.label,
        title: `Git 审查 · ${r.label}`,
        summary: r.summary ? r.summary.replace(/\s+/g, ' ').slice(0, 90) : `范围：${r.target}`,
      });
    }

    // 3. Knowledge Q&A
    const knowledgeRows = deps.db.all<{ id: string; projectId: string; title: string; updatedAt: number }>(sql`
      SELECT id, project_id AS projectId, title, updated_at AS updatedAt
      FROM knowledge_conversations
      WHERE updated_at >= ${startMs} AND updated_at <= ${endMs}${projectClause}
      ORDER BY updated_at DESC
      LIMIT 51
    `);
    for (const k of take(knowledgeRows, 50)) {
      pushItem({
        key: `knowledge:${k.id}`,
        kind: WorkbenchActivityKind.Knowledge,
        at: k.updatedAt,
        date: formatDateInTz(k.updatedAt, deps.timeZone),
        time: formatTimeInTz(k.updatedAt, deps.timeZone),
        projectId: k.projectId,
        projectName: projectNames.get(k.projectId) ?? null,
        ref: '知识问答',
        title: k.title,
        summary: '项目知识调研',
      });
    }

    // 继续讨论会推进 updated_at。按轮次找回该日期的会话，跨日回合在开始和结束日都能查到。
    const chatRows = deps.db.all<{ id: string; projectId: string | null; title: string; updatedAt: number }>(sql`
      WITH activity(id, at) AS (
        SELECT id, updated_at FROM assistant_conversations WHERE updated_at BETWEEN ${startMs} AND ${endMs}
        UNION ALL
        SELECT conversation_id, CASE WHEN ended_at BETWEEN ${startMs} AND ${endMs} THEN ended_at ELSE started_at END
        FROM assistant_turns
        WHERE started_at BETWEEN ${startMs} AND ${endMs} OR ended_at BETWEEN ${startMs} AND ${endMs}
      )
      SELECT id, project_id AS projectId, title, MAX(at) AS updatedAt
      FROM assistant_conversations JOIN activity USING (id)
      WHERE archived = 0${projectClause}
      GROUP BY id ORDER BY updatedAt DESC, id
      LIMIT 51
    `);
    for (const c of take(chatRows, 50)) {
      pushItem({
        key: `chat:${c.id}`,
        kind: WorkbenchActivityKind.Chat,
        at: c.updatedAt,
        date: formatDateInTz(c.updatedAt, deps.timeZone),
        time: formatTimeInTz(c.updatedAt, deps.timeZone),
        projectId: c.projectId,
        projectName: c.projectId ? (projectNames.get(c.projectId) ?? null) : null,
        ref: '会话',
        title: c.title,
        summary: '主会话协作',
      });
    }

    // 5. Decks (PPT)
    const deckRows = deps.db.all<{ id: string; projectId: string | null; title: string; updatedAt: number }>(sql`
      SELECT id, project_id AS projectId, title, updated_at AS updatedAt
      FROM decks
      WHERE updated_at >= ${startMs} AND updated_at <= ${endMs}${projectClause}
      ORDER BY updated_at DESC
      LIMIT 31
    `);
    for (const d of take(deckRows, 30)) {
      pushItem({
        key: `deck:${d.id}`,
        kind: WorkbenchActivityKind.Deck,
        at: d.updatedAt,
        date: formatDateInTz(d.updatedAt, deps.timeZone),
        time: formatTimeInTz(d.updatedAt, deps.timeZone),
        projectId: d.projectId,
        projectName: d.projectId ? (projectNames.get(d.projectId) ?? null) : null,
        ref: 'PPT',
        title: d.title,
        summary: '演示文稿更新',
      });
    }

    // 6. Completed todos in range
    const doneTodos = deps.repo.listTodos({ from, to, status: 'done' });
    for (const t of doneTodos) {
      const at = t.completedAt ?? t.updatedAt;
      pushItem({
        key: `todo:${t.id}`,
        kind: WorkbenchActivityKind.Todo,
        at,
        date: t.date,
        time: formatTimeInTz(at, deps.timeZone),
        projectId: t.projectId,
        projectName: t.projectId ? (projectNames.get(t.projectId) ?? null) : null,
        ref: '待办',
        title: t.title,
        summary: '已完成待办',
      });
    }

    // 7. Notes updated in range
    const noteList = take(
      deps.repo
        .listNotes()
        .filter(
          (n) =>
            n.updatedAt >= startMs &&
            n.updatedAt <= endMs &&
            (!projectFilter || (n.projectId !== null && projectFilter.has(n.projectId))),
        ),
      30,
    );
    for (const n of noteList) {
      pushItem({
        key: `note:${n.id}`,
        kind: WorkbenchActivityKind.Note,
        at: n.updatedAt,
        date: formatDateInTz(n.updatedAt, deps.timeZone),
        time: formatTimeInTz(n.updatedAt, deps.timeZone),
        projectId: n.projectId,
        projectName: n.projectId ? (projectNames.get(n.projectId) ?? null) : null,
        ref: '笔记',
        title: n.title,
        summary: n.content.replace(/\s+/g, ' ').slice(0, 80) || '专题笔记',
      });
    }

    // 8. 同步读完本地记录再等待 Git，避免时间线和同次读取的待办进度相互矛盾。
    const email = deps.settings.get('git.commitIdentity')?.email ?? null;
    const key = input.dayView
      ? JSON.stringify([from, to, email, projectList.map((p) => [p.id, p.name, p.repoPath])])
      : undefined;
    let commits = key ? pending.get(key) : undefined;
    if (!commits) {
      commits = readCommits(projectList, startMs, endMs, email);
      if (key) {
        commits = commits.finally(() => pending.delete(key));
        pending.set(key, commits);
      }
    }
    for (const res of await commits) {
      if (res.truncated) sourceTruncated = true;
      for (const c of res.items) pushItem(c);
    }
    items.sort((a, b) => b.at - a.at);
    const countsByKind: Record<string, number> = {};
    for (const item of items) {
      countsByKind[item.kind] = (countsByKind[item.kind] ?? 0) + 1;
    }

    const total = items.length;
    const truncated = sourceTruncated || total > WORKBENCH_ACTIVITY_MAX_ITEMS;
    return {
      from,
      to,
      total,
      truncated,
      items: items.slice(0, WORKBENCH_ACTIVITY_MAX_ITEMS),
      countsByKind,
    };
  };
}
