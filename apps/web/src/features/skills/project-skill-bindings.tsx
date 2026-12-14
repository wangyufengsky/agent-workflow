import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { workflowRolesQuery, workflowsQuery } from '../tasks/tasks.queries.ts';
import { SkillScopeEditor } from './skill-scope-editor.tsx';
import styles from './skills.module.css';
import { skillCatalogQuery, skillsQuery } from './skills.queries.ts';

export function ProjectSkillBindings({ projectId }: { projectId: string }) {
  const [editing, setEditing] = useState<string>();
  const library = useQuery(skillsQuery);
  const catalog = useQuery(skillCatalogQuery);
  const roles = useQuery(workflowRolesQuery);
  const workflows = useQuery(workflowsQuery);
  const projects = useQuery(projectsQuery);
  const queries = [library, catalog, roles, workflows, projects];
  const error = queries.find((q) => q.isError)?.error;
  const scopes = new Map(catalog.data?.scopes.map((s) => [s.id, s]));
  const items = library.data?.filter((skill) => skill.projectId === undefined || skill.projectId === projectId);
  const selected = items?.find((s) => s.id === editing);
  const scope = selected && scopes.get(selected.id);
  const options = { projects: projects.data ?? [], workflows: workflows.data ?? [], roles: roles.data ?? [] };
  return (
    <Panel title={C.bindingTitle}>
      <p className="hint">
        {C.bindingHint}{' '}
        <Link to={ROUTES.skills} className="link">
          {C.title}
        </Link>
      </p>
      {error != null ? (
        <ErrorState error={error} />
      ) : queries.some((q) => q.isPending) ? (
        <span className="spin" />
      ) : (
        <div className={styles.options}>
          {items?.length === 0 && <p className="hint">{C.empty}</p>}
          {items?.map((skill) => {
            const allowed =
              scopes.get(skill.id)?.bindings.filter((b) => b.projectId === null || b.projectId === projectId) ?? [];
            return (
              <div className={styles.option} key={skill.id}>
                <div className={styles.optionText}>
                  <strong>{skill.name}</strong>
                  {allowed.length === 0 && <small>{C.unbound}</small>}
                  {allowed.map((b) => {
                    const workflow = 'workflowKey' in b ? b.workflowKey : undefined;
                    const target = workflow
                      ? C.legacyBinding(options.workflows.find((w) => w.key === workflow)?.name ?? workflow)
                      : b.projectId === null
                        ? C.allProjects
                        : options.projects.find((p) => p.id === projectId)?.name;
                    const { roleIds } = b;
                    const names =
                      roleIds === null
                        ? C.allRoles
                        : options.roles
                            .filter((r) => roleIds.includes(r.id))
                            .map((r) => r.name)
                            .join('、');
                    return (
                      <small key={JSON.stringify([b.projectId, workflow])}>
                        {target} · {names}
                      </small>
                    );
                  })}
                </div>
                <Button size="sm" aria-label={C.editFor(skill.name)} onClick={() => setEditing(skill.id)}>
                  {C.editScope}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {selected && scope && (
        <SkillScopeEditor
          scope={scope}
          sourceProject={selected.projectId}
          options={options}
          initialProject={projectId}
          onClose={() => setEditing(undefined)}
        />
      )}
    </Panel>
  );
}
