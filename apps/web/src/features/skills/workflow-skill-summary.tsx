import { useQuery } from '@tanstack/react-query';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import { skillCatalogQuery, skillsQuery } from './skills.queries.ts';
import { UsedSkills } from './used-skills.tsx';

export function WorkflowSkillSummary({ projectId, workflowKey }: { projectId: string; workflowKey: string }) {
  const catalog = useQuery(skillCatalogQuery);
  const ids = new Set(
    catalog.data?.scopes
      .filter(({ bindings }) =>
        bindings.some(
          (binding) =>
            (binding.projectId === null || binding.projectId === projectId) &&
            (!('workflowKey' in binding) || binding.workflowKey === workflowKey),
        ),
      )
      .map((s) => s.id),
  );
  const library = useQuery({ ...skillsQuery, enabled: ids.size > 0 });
  const skills = library.data?.filter((s) => ids.has(s.id)) ?? [];
  return skills.length === 0 ? null : <UsedSkills label={C.available} skills={skills} />;
}
