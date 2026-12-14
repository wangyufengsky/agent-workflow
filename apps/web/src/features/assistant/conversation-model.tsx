import { type AssistantConversationDTO, ErrorCode, type ModelEffort, RuntimeStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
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

export function useConversationModel(
  conversation: AssistantConversationDTO | undefined,
  projectId: string | null,
  home = false,
) {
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
  // 启动时服务端先返回空目录。运行状态和目录必须来自同一次环境检测。
  const catalogReady = environment.isSuccess && environment.data.opencode.status === RuntimeStatus.Ready;
  const missing =
    catalogReady && key !== undefined && (!selected || (!!variant && !selected.variants.includes(variant)));
  const change = (modelPreference: ModelEffort | null) => {
    if (conversation) save.mutate({ id: conversation.id, modelPreference });
    else setDraft(modelPreference);
  };
  const id = useId();
  const [compact, setCompact] = useState(false);
  // 右侧工作区可单独调宽。按输入框能用的宽度收起选项，保持同一对原生选择框和斜杠快捷键。
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  useLayoutEffect(() => {
    if (!form || !home) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width < 380);
    });
    observer.observe(form);
    return () => observer.disconnect();
  }, [form, home]);
  const notice = (
    <>
      {missing && <span role="status">{ERROR_COPY[ErrorCode.AssistantModelUnavailable]}</span>}
      {save.isError && <ErrorState error={save.error} />}
      {environment.isError && <ErrorState error={environment.error} onRetry={() => void environment.refetch()} />}
    </>
  );
  const follow =
    agent && conversation?.agent ? D.followAgent(D.agent(conversation.agent), agent.model) : C.follow(global ?? '');
  const label = preference ? preference.model : follow;
  const followLabel = home && selected && !preference && !agent ? `${selected.name} · ${C.follow('')}` : follow;
  const picker = (
    <>
      <select
        ref={ref}
        aria-label={C.model}
        title={label}
        className={styles.model}
        disabled={save.isPending}
        value={preference?.model ?? ''}
        onChange={(e) => change(e.target.value ? { model: e.target.value, variant: null } : null)}
      >
        <option value="">{followLabel}</option>
        {preference && !selected && (
          <option value={preference.model}>{missing ? C.unavailable(preference.model) : preference.model}</option>
        )}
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
            <option value={variant}>{missing ? C.unavailable(variant) : variant}</option>
          )}
          {selected.variants.map((v) => (
            <option key={v} value={v}>
              {effortLabel(v)}
            </option>
          ))}
        </select>
      )}
    </>
  );
  return {
    ref,
    formRef: setForm,
    pending: save.isPending,
    notice,
    picker: !home ? (
      <>
        {picker}
        {notice}
      </>
    ) : (
      <>
        {compact && (
          <button className={styles.footIcon} type="button" popoverTarget={id} title={label} aria-label={C.model}>
            <Icon name="sliders" size="sm" />
          </button>
        )}
        <div className={styles.models} id={id} popover={compact ? 'auto' : undefined}>
          {picker}
        </div>
      </>
    ),
  };
}
