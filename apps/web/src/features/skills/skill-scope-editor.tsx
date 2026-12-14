import {
  type ProjectDTO,
  type RoleDTO,
  type RoleSkillScope,
  type SkillBindingScope,
  setSkillScopeOp,
  type UserSkillScope,
  type WorkflowSummaryDTO,
} from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import styles from './skills.module.css';

export type ScopeOptions = { projects: ProjectDTO[]; workflows: WorkflowSummaryDTO[]; roles: RoleDTO[] };
type BindingDraft = SkillBindingScope & { key: string };

function BindingFields({
  row,
  index,
  options,
  sourceProject,
  onChange,
  onRemove,
}: {
  row: BindingDraft;
  index: number;
  options: ScopeOptions;
  sourceProject: string | undefined;
  onChange(changes: RoleSkillScope): void;
  onRemove(): void;
}) {
  const { projectId, roleIds } = row;
  const project = options.projects.find((item) => item.id === projectId);
  return (
    <fieldset className={styles.bindingFields}>
      <legend>{C.bindingNumber(index + 1)}</legend>
      {'workflowKey' in row ? (
        <>
          <div className="row">
            <strong className="grow">{project?.name ?? C.removedProject}</strong>
            <IconButton label={C.removeBinding} icon="x" onClick={onRemove} />
          </div>
          <span>
            {C.legacyBinding(options.workflows.find((w) => w.key === row.workflowKey)?.name ?? row.workflowKey)}
          </span>
          <span className="hint">
            {roleIds === null
              ? C.allRoles
              : options.roles
                  .filter((role) => roleIds.includes(role.id))
                  .map((role) => role.name)
                  .join('、')}
          </span>
          <div>
            <Button size="sm" onClick={() => onChange({ projectId: row.projectId, roleIds: row.roleIds ?? [] })}>
              {C.convertBinding}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className={styles.projectField}>
            <label className="field grow">
              <span className="label">{C.project}</span>
              <select
                className="input"
                value={row.projectId ?? 'all'}
                onChange={(event) =>
                  onChange({
                    projectId: event.target.value === 'all' ? null : event.target.value,
                    roleIds: row.roleIds,
                  })
                }
              >
                <option disabled value="">
                  {C.pickProject}
                </option>
                {sourceProject === undefined && <option value="all">{C.allProjects}</option>}
                {options.projects
                  .filter((p) => sourceProject === undefined || p.id === sourceProject)
                  .map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
              </select>
            </label>
            <IconButton label={C.removeBinding} icon="x" onClick={onRemove} />
          </div>
          <fieldset className={styles.roleOptions}>
            <legend>{C.matchingRoles}</legend>
            {options.roles.map(({ id, name }) => (
              <label className="check" key={id}>
                <input
                  type="checkbox"
                  checked={row.roleIds.includes(id)}
                  onChange={(event) =>
                    onChange({
                      projectId,
                      roleIds: event.target.checked ? [...row.roleIds, id] : row.roleIds.filter((role) => role !== id),
                    })
                  }
                />
                <span>{name}</span>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </fieldset>
  );
}

export function SkillScopeEditor({
  scope,
  sourceProject,
  initialProject,
  options,
  onClose,
}: {
  scope: UserSkillScope;
  sourceProject: string | undefined;
  initialProject?: string;
  options: ScopeOptions;
  onClose(): void;
}) {
  const cache = useQueryClient();
  const [assistantAuto, setAssistantAuto] = useState(scope.assistantAuto === true);
  const [assistantEnabled, setAssistantEnabled] = useState(scope.assistantEnabled);
  const [draft, setDraft] = useState<BindingDraft[]>(() =>
    scope.bindings.map((binding) => ({ ...binding, key: crypto.randomUUID() })),
  );
  const bindings = draft.map(({ key: _key, ...binding }) => binding);
  const grants = bindings.filter((row): row is RoleSkillScope => !('workflowKey' in row));
  const incomplete = grants.some((row) => row.projectId === '' || row.roleIds.length === 0);
  const assigned = new Set(grants.map((row) => row.projectId));
  const duplicate = assigned.size !== grants.length;
  const canAdd =
    sourceProject === undefined
      ? !assigned.has(null) || options.projects.some((p) => !assigned.has(p.id))
      : options.projects.some((p) => p.id === sourceProject) && !assigned.has(sourceProject);
  const save = useMutation({
    mutationFn: () => callOperation(setSkillScopeOp, { id: scope.id, assistantEnabled, assistantAuto, bindings }),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.skills });
      onClose();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={C.editScope}
      description={C.editScopeHint}
      footer={
        <>
          <Button disabled={save.isPending} onClick={onClose}>
            {C.cancel}
          </Button>
          <Button
            variant="primary"
            pending={save.isPending}
            disabled={incomplete || duplicate}
            onClick={() => save.mutate()}
          >
            {C.save}
          </Button>
        </>
      }
    >
      <div className={styles.scopeDraft}>
        <label className="check">
          <input
            type="checkbox"
            checked={assistantEnabled}
            onChange={(event) => setAssistantEnabled(event.target.checked)}
          />
          <span>{C.assistantToggle}</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={assistantAuto} onChange={(event) => setAssistantAuto(event.target.checked)} />
          <span>{C.autoToggle}</span>
        </label>
        <p className="hint">{C.autoHint}</p>
        <p className="hint">{C.roleHint}</p>
        {draft.map((row, index) => (
          <BindingFields
            key={row.key}
            row={row}
            sourceProject={sourceProject}
            index={index}
            options={options}
            onChange={(changes) =>
              setDraft((current) =>
                current.map((item) => (item.key === row.key ? { key: item.key, ...changes } : item)),
              )
            }
            onRemove={() => setDraft((current) => current.filter((item) => item.key !== row.key))}
          />
        ))}
        <div>
          <Button
            icon="plus"
            disabled={!canAdd || assigned.has('')}
            onClick={() =>
              setDraft((current) => [
                ...current,
                {
                  key: crypto.randomUUID(),
                  projectId: sourceProject ?? (initialProject && !assigned.has(initialProject) ? initialProject : ''),
                  roleIds: [],
                },
              ])
            }
          >
            {C.addBinding}
          </Button>
        </div>
        {incomplete && <p className="hint">{C.incompleteScope}</p>}
        {duplicate && (
          <p role="alert" className="hint">
            {C.duplicateScope}
          </p>
        )}
        {save.isError && <ErrorState error={save.error} />}
      </div>
    </Dialog>
  );
}
