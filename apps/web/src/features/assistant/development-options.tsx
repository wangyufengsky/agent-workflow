import { type AssistantConversationDTO, DevelopmentRole, listDevelopmentAgentsOp, type ModelEffort } from '@aw/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ModelEffortField } from '../../components/model-effort-field.tsx';
import { DEVELOPMENT_COPY as C } from '../../copy/development.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { usableModels } from '../onboarding/usable-models.ts';
import s from './development.module.css';
import { useDraftPreference } from './use-ask.ts';

export const developmentAgentsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ['development', 'agents', projectId],
    queryFn: () => callOperation(listDevelopmentAgentsOp, { projectId }),
    enabled: !!projectId,
  });

/** 角色编辑和新建开发对话沿用同一份项目模型目录、推理档位及过期偏好提示。 */
export function useDevelopmentModel(
  projectId: string | null,
  value: ModelEffort | null,
  onChange: (value: ModelEffort | null) => void,
  fallback = C.defaultModel,
  inherited?: ModelEffort | null,
) {
  const env = useQuery(environmentQuery);
  const models = usableModels(env.data?.models.available ?? [], projectId);
  const effective = value ?? inherited;
  const key = effective?.model;
  const selected = models.find((m) => `${m.providerId}/${m.modelId}` === key);
  const missingVariant = effective?.variant && selected && !selected.variants.includes(effective.variant);
  return {
    unavailable: !!key && (!selected || !!missingVariant),
    fields: (
      <>
        <label className="field">
          {C.model}
          <select
            className="select"
            value={value?.model ?? ''}
            onChange={(e) => onChange(e.target.value ? { model: e.target.value, variant: null } : null)}
          >
            <option value="">{fallback}</option>
            {value && key && !selected && (
              <option value={key} disabled>
                {WORKBENCH_COPY.unavailable(key)}
              </option>
            )}
            {models.map((m) => (
              <option key={`${m.providerId}/${m.modelId}`} value={`${m.providerId}/${m.modelId}`}>
                {m.name} · {m.providerId}
              </option>
            ))}
          </select>
        </label>
        {!value && key && !selected && env.isSuccess && <span role="status">{WORKBENCH_COPY.unavailable(key)}</span>}
        {key && selected && (
          <ModelEffortField
            model={selected}
            value={value}
            {...(!value && inherited && { inherited })}
            onChange={(choice) => onChange(choice ?? (value ? { model: key, variant: null } : null))}
          />
        )}
        {key && missingVariant && effective.variant && (
          <div className={s.row}>
            <span role="status">{C.missingEffort(effective.variant)}</span>
            <Button size="sm" onClick={() => onChange({ model: key, variant: null })}>
              {C.resetEffort}
            </Button>
          </div>
        )}
        {env.isError && <ErrorState error={env.error} onRetry={() => void env.refetch()} />}
      </>
    ),
  };
}

type Choice = { agentId: string; modelPreference: ModelEffort | null };

export function useDevelopmentOptions(
  projectId: string,
  source: AssistantConversationDTO | undefined,
  changeDraft: boolean,
  agentId: string = DevelopmentRole.Plan,
) {
  const [draft] = useDraftPreference(projectId);
  const [selection, setSelection] = useState<{ projectId: string; choice: Choice }>();
  const set = (choice?: Choice) => setSelection(choice ? { projectId, choice } : undefined);
  const agents = useQuery(developmentAgentsQuery(projectId));
  const current =
    selection?.projectId === projectId
      ? selection.choice
      : {
          agentId,
          modelPreference: source ? (source.projectId === projectId ? source.modelPreference : null) : draft,
        };
  const selected = agents.data?.items.find((a) => a.id === current.agentId);
  const role = selected?.role ?? Object.values(DevelopmentRole).find((r) => r === current.agentId);
  const model = useDevelopmentModel(
    projectId,
    current.modelPreference,
    (modelPreference) => set({ ...current, modelPreference }),
    selected?.modelPreference ? C.followAgent(C.agent(selected), selected.modelPreference.model) : C.defaultModel,
    selected?.modelPreference,
  );
  // 已有开发草稿原地换目录时，角色和模型由服务端原样保留，不能展示不会生效的选项。
  if (changeDraft && source?.agent) {
    return {
      role: source.agent.role,
      reset: () => set(undefined),
      input: {},
      blocked: false,
      fields: (
        <div className={s.block}>
          <strong>{C.agentMode(source.agent)}</strong>
          <span>{C.keepDraft}</span>
        </div>
      ),
    };
  }
  return {
    role,
    reset: () => set(undefined),
    input: current,
    blocked: !role || model.unavailable,
    fields: (
      <section className={s.block} aria-label={C.setup}>
        <label className="field">
          {C.workMode}
          <select
            className="select"
            value={current.agentId}
            onChange={(e) => set({ ...current, agentId: e.target.value })}
          >
            {Object.values(DevelopmentRole).map((r) => (
              <option key={r} value={r}>
                {C.mode(r)}
              </option>
            ))}
            {agents.data?.items
              .filter((a) => !a.builtin)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {C.agentMode(a)}
                </option>
              ))}
            {!role && (
              <option disabled value={current.agentId}>
                {C.missingAgent}
              </option>
            )}
          </select>
        </label>
        {role && <span className="hint">{C.about[role]}</span>}
        {agents.isError && <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />}
        {model.fields}
        <span className="hint">{C.newApproval}</span>
      </section>
    ),
  };
}
