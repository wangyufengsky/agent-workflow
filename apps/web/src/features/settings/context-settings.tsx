import type { Settings } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { usableModels } from '../onboarding/usable-models.ts';

export function ContextSettings({
  settings,
  set,
  busy,
}: {
  settings: Settings;
  set: (patch: Partial<Settings>) => void;
  busy: boolean;
}) {
  const env = useQuery(environmentQuery);
  const models = usableModels(env.data?.models.available ?? [], null);
  const model = settings['ai.contextSummaryModel'];
  const on = settings['ai.contextEngine'];
  const missing = model !== null && !models.some((m) => m.providerId + '/' + m.modelId === model);
  return (
    <>
      <div className="row">
        <div className="grow col">
          <span className="label" id="context-engine-label">
            {C.contextEngine}
          </span>
          <span className="hint" id="context-engine-hint">
            {C.engineHint}
          </span>
        </div>
        <button
          type="button"
          className="switch"
          role="switch"
          disabled={busy}
          aria-labelledby="context-engine-label"
          aria-describedby="context-engine-hint"
          aria-checked={on}
          onClick={() => set({ 'ai.contextEngine': !on })}
        />
      </div>
      <div className="field">
        <label className="label" htmlFor="context-summary-model">
          {C.contextManager}
        </label>
        <select
          className="select"
          id="context-summary-model"
          disabled={!on || busy}
          aria-describedby="context-summary-hint"
          value={model ?? ''}
          onChange={(e) => set({ 'ai.contextSummaryModel': e.target.value || null })}
        >
          <option value="">{C.followConversation}</option>
          {missing && (
            <option value={model} disabled>
              {model}
            </option>
          )}
          {models.map((m) => (
            <option key={m.providerId + '/' + m.modelId} value={m.providerId + '/' + m.modelId}>
              {m.name}（{m.providerId}/{m.modelId}）
            </option>
          ))}
        </select>
        {missing && env.isSuccess && (
          <span role="status" className="hint">
            {C.contextUnavailable}
          </span>
        )}
        <p className="hint" id="context-summary-hint">
          {C.contextHint}
        </p>
      </div>
    </>
  );
}
