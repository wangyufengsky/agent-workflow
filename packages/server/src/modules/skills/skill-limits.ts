import { AppError, ErrorCode, SKILL_SELECTION_MAX } from '@aw/shared';
import type { SkillBindingRow, SkillGrant } from './skills.repo.ts';

/** 每个角色实际加载的不同 Skill 数受限。全局授权也适用于以后添加的项目。 */
export function checkSkillLimits(grants: SkillGrant[], legacy: SkillBindingRow[]) {
  const workflows = Map.groupBy(legacy, (row) => row.projectId);
  for (const [roleId, rows] of Map.groupBy(grants, (row) => row.roleId)) {
    const projects = Map.groupBy(rows, (row) => row.projectId);
    const global = projects.get(null) ?? [];
    const targets = new Set([...projects.keys(), ...workflows.keys()]);
    for (const projectId of targets) {
      const ids = new Set(global.map((row) => row.skillId));
      for (const row of projects.get(projectId) ?? []) ids.add(row.skillId);
      const existing = projectId === null ? [] : (workflows.get(projectId) ?? []);
      const groups = Map.groupBy(existing, (row) => row.workflowKey);
      if (
        ids.size > SKILL_SELECTION_MAX ||
        [...groups.values()].some((group) => {
          const effective = new Set(ids);
          for (const item of group)
            if (item.roleIds === null || item.roleIds.includes(roleId)) effective.add(item.skillId);
          return effective.size > SKILL_SELECTION_MAX;
        })
      )
        throw new AppError(ErrorCode.SkillBindingLimit, 'Role already has the maximum skills', { projectId, roleId });
    }
  }
}
