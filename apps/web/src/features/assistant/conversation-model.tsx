import { type AssistantConversationDTO, ErrorCode, type ModelEffort } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { effortLabel } from '../../components/model-effort-field.tsx';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SETTINGS_COPY } from '../../copy/settings.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { usableModels } from '../onboarding/usable-models.ts';
import { useSettings } from '../settings/settings.queries.ts';
import styles from './assistant.module.css';
import { useUpdateConversation } from './assistant.queries.ts';
import { useDraftPreference } from './use-ask.ts';

export function useConversationModel(conversation: AssistantConversationDTO | undefined, projectId: string | null) {
  const ref = useRef<HTMLSelectElement>(null);
  const [draft, setDraft] = useDraftPreference(projectId);
  const save = useUpdateConversation();
  const settings = useSettings();
  const environment = useQuery(environmentQuery);
  const catalog = environment.data?.models;
  // 通用助手在自己的目录运行，项目专属提供商仅在项目目录中可用。
  const models = usableModels(catalog?.available ?? [], conversation?.workspace?.projectId ?? null);
  const preference = conversation === undefined ? draft : conversation.modelPreference;
  const agent = conversation?.agent?.modelPreference;
  const global = agent?.model ?? settings['ai.defaultModel'] ?? catalog?.defaultModel;
  const key = preference?.model ?? global;
  const selected = models.find((m) => `${m.providerId}/${m.modelId}` === key);
  const defaultEffort = agent ?? settings['ai.defaultEffort'];
  const variant =
    preference === null ? (defaultEffort?.model === global ? defaultEffort?.variant : null) : preference.variant;
  const missing =
    key !== undefined && catalog !== undefined && (!selected || (!!variant && !selected.variants.includes(variant)));
  const change = (modelPreference: ModelEffort | null) => {
    if (conversation) save.mutate({ id: conversation.id, modelPreference });
    else setDraft(modelPreference);
  };
  return {
    ref,
    pending: save.isPending,
    picker: (
      <>
        <select
          ref={ref}
          aria-label={C.model}
          title={key ?? C.model}
          className={styles.model}
          disabled={save.isPending}
          value={preference?.model ?? ''}
          onChange={(e) => change(e.target.value ? { model: e.target.value, variant: null } : null)}
        >
          <option value="">
            {agent && conversation?.agent
              ? D.followAgent(D.agent(conversation.agent), agent.model)
              : C.follow(global ?? '')}
          </option>
          {preference && !selected && <option value={preference.model}>{C.unavailable(preference.model)}</option>}
          {models.map((m) => (
            <option key={`${m.providerId}/${m.modelId}`} value={`${m.providerId}/${m.modelId}`}>
              {m.name} · {m.providerId}
            </option>
          ))}
        </select>
        {selected && key && (selected.variants.length > 0 || variant) && (
          <select
            className={styles.model}
            aria-label={SETTINGS_COPY.effort}
            value={variant ?? ''}
            disabled={save.isPending}
            onChange={(e) => change({ model: key, variant: e.target.value || null })}
          >
            <option value="">{SETTINGS_COPY.effortDefault}</option>
            {variant && !selected.variants.includes(variant) && (
              <option value={variant}>{C.unavailable(variant)}</option>
            )}
            {selected.variants.map((v) => (
              <option key={v} value={v}>
                {effortLabel(v)}
              </option>
            ))}
          </select>
        )}
        {missing && <span role="status">{ERROR_COPY[ErrorCode.AssistantModelUnavailable]}</span>}
        {save.isError && <ErrorState error={save.error} />}
        {environment.isError && <ErrorState error={environment.error} onRetry={() => void environment.refetch()} />}
      </>
    ),
  };
}
