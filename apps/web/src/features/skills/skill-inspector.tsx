/// <reference lib="esnext.typedarrays" />
import { exportSkillOp, type UserSkillDTO } from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { saveBytes } from '../../app/save-file.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Tabs } from '../../components/tabs.tsx';
import { GENERATE_COPY as G } from '../../copy/skill-generation.ts';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import type { Audience, CatalogEntry } from './skill-catalog.ts';
import { SkillFiles } from './skill-files.tsx';
import type { ScopeOptions } from './skill-scope-editor.tsx';
import styles from './skills.module.css';
import { skillVersionQuery } from './skills.queries.ts';

function AudienceChips({ items }: { items: Audience[] }) {
  return (
    <div className={styles.chips}>
      {items.map(({ id, name }) => (
        <span key={id}>{name}</span>
      ))}
    </div>
  );
}

function SkillUsage({ entry, options, onEdit }: { entry: CatalogEntry; options: ScopeOptions; onEdit(): void }) {
  if (entry.kind === 'builtin') {
    return (
      <div className={styles.detailBody}>
        <section className={styles.scopeSection}>
          <h4>
            <Icon name="users" size="sm" />
            {C.availableRoles}
          </h4>
          {entry.audiences.length ? (
            <AudienceChips items={entry.audiences} />
          ) : (
            <p className="hint">{C.unconfigured}</p>
          )}
        </section>
        <section className={styles.scopeSection}>
          <h4>{C.trigger}</h4>
          <p className="hint">{entry.trigger}</p>
        </section>
        <p className="hint">{C.systemAssigned}</p>
      </div>
    );
  }

  return (
    <div className={styles.detailBody}>
      <section className={styles.scopeSection}>
        <h4>
          <Icon name="sparkle" size="sm" />
          {C.assistant}
        </h4>
        {entry.scope.assistantEnabled && <p className="hint">{C.assistantOn}</p>}
        {entry.scope.assistantAuto && <p className="hint">{C.autoOn}</p>}
        {!entry.scope.assistantAuto && !entry.scope.assistantEnabled && <p className="hint">{C.assistantOff}</p>}
      </section>
      <section className={styles.scopeSection}>
        <h4>
          <Icon name="flow" size="sm" />
          {C.projectBinding}
        </h4>
        {entry.scope.bindings.length === 0 && <p className="hint">{C.unbound}</p>}
        {entry.scope.bindings.map((binding) => {
          const { projectId, roleIds } = binding;
          const workflowKey = 'workflowKey' in binding ? binding.workflowKey : undefined;
          const project = options.projects.find(({ id }) => id === projectId);
          const workflow = options.workflows.find(({ key }) => key === workflowKey);
          return (
            <div className={styles.scopeBinding} key={JSON.stringify([projectId, workflowKey])}>
              {projectId === null ? (
                <strong>{C.allProjects}</strong>
              ) : project === undefined ? (
                C.removedProject
              ) : (
                <Link to={ROUTES.project} params={{ projectId }} className="link">
                  {project.name}
                </Link>
              )}
              {workflowKey !== undefined && <p className="hint">{C.legacyBinding(workflow?.name ?? workflowKey)}</p>}
              <AudienceChips
                items={
                  roleIds === null
                    ? [{ id: 'all', name: C.allRoles }]
                    : options.roles.filter(({ id }) => roleIds.includes(id))
                }
              />
            </div>
          );
        })}
      </section>
      <div>
        <Button size="sm" onClick={onEdit}>
          {C.editScope}
        </Button>
      </div>
    </div>
  );
}

function SkillVersion({ skill, edit }: { skill: UserSkillDTO; edit(): void }) {
  const [chosen, setChosen] = useState<number>();
  const version = chosen ?? skill.version;
  const current = useQuery(skillVersionQuery(skill.id, version));
  const archive = useMutation({
    mutationFn: async () => {
      const { filename, zip } = await callOperation(exportSkillOp, { id: skill.id, version });
      return saveBytes(filename, Uint8Array.fromBase64(zip));
    },
  });
  if (current.isError) return <ErrorState error={current.error} />;
  if (current.isPending) return <span className="spin" />;
  return (
    <section className={styles.detailBody}>
      <div className="row wrap">
        <select
          aria-label={C.versionPicker}
          className="input"
          value={version}
          onChange={(e) => setChosen(Number(e.target.value))}
        >
          {current.data.versions.map((v) => (
            <option key={v} value={v}>
              {C.version(v)}
            </option>
          ))}
        </select>
        <Button size="sm" pending={archive.isPending} onClick={() => archive.mutate()}>
          {G.export}
        </Button>
        {archive.isError && <ErrorState error={archive.error} />}
        {version === skill.version ? (
          <Button size="sm" icon="edit" onClick={edit}>
            {C.editFiles}
          </Button>
        ) : (
          <span className="hint">{C.readOnly}</span>
        )}
      </div>
      <span className="hint">
        {C.origin} · {current.data.origin ?? C.original}
      </span>
      <SkillFiles key={version} source={current.data.source} files={current.data.files} />
    </section>
  );
}

export function SkillInspector({
  entry,
  options,
  onEditScope,
  onEditSource,
  onDelete,
}: {
  entry: CatalogEntry;
  options: ScopeOptions;
  onEditScope(): void;
  onEditSource(): void;
  onDelete(): void;
}) {
  return (
    <aside className={styles.inspector} aria-label={C.detail}>
      <header className={styles.detailHeader}>
        <div className="row wrap">
          <h2 className="grow">{entry.title}</h2>
          <span className="hint">{entry.kind === 'builtin' ? C.builtinReadOnly : C.mine}</span>
        </div>
        {(entry.name !== entry.title || entry.kind === 'mine') && (
          <p className="hint mono">{entry.kind === 'mine' ? C.version(entry.skill.version) : entry.name}</p>
        )}
        <p className="hint">{entry.description}</p>
        {entry.kind === 'mine' && entry.skill.projectId && (
          <p className="hint">
            {C.onlyProject} ·{' '}
            {options.projects.find((project) => project.id === entry.skill.projectId)?.name ?? C.removedProject}
          </p>
        )}
      </header>
      <Tabs
        items={[
          {
            value: 'scope',
            label: C.scope,
            content: <SkillUsage entry={entry} options={options} onEdit={onEditScope} />,
          },
          {
            value: 'source',
            label: C.source,
            content: (
              <div className={styles.detailBody}>
                {entry.kind === 'mine' && (
                  <div className="row wrap">
                    <Button size="sm" icon="edit" onClick={onEditSource}>
                      {C.editSource}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={onDelete}>
                      {C.delete}
                    </Button>
                  </div>
                )}
                {entry.kind === 'builtin' && (
                  <Button size="sm" onClick={onEditSource}>
                    {C.copy}
                  </Button>
                )}
                <pre className={styles.markdown}>{entry.source}</pre>
              </div>
            ),
          },
          ...(entry.kind === 'mine'
            ? [
                {
                  value: 'files',
                  label: C.files + ' · ' + C.versions,
                  content: <SkillVersion key={entry.skill.version} skill={entry.skill} edit={onEditSource} />,
                },
              ]
            : []),
        ]}
      />
    </aside>
  );
}
