import type { Settings } from '@aw/shared';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { CONNECTION_COPY } from '../../copy/runtime.ts';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { OpencodeConnectionForm } from '../runtime/opencode-connection.tsx';
import { AboutPanel } from './about-panel.tsx';
import { AssistantSettings } from './assistant-settings.tsx';
import { CompanionSettings } from './companion-settings.tsx';
import { DatabaseDriverSettings } from './database-driver-settings.tsx';
import { ExecutionSettings } from './execution-settings.tsx';
import { HostingAccountsSettings } from './hosting-accounts.tsx';
import { NetworkSettings } from './network-settings.tsx';
import { Segmented } from './setting-inputs.tsx';
import { useSettings, useUpdateSettings } from './settings.queries.ts';
import { SettingsGroup } from './settings-group.tsx';
import { ThemePicker } from './theme-picker.tsx';
import { WebsiteSettings } from './website-settings.tsx';

export function SettingsPage() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const set = (patch: Partial<Settings>) => update.mutate(patch);

  return (
    <div className="page narrow">
      <div className="page-head">
        <h1 className="title grow">{C.title}</h1>
      </div>
      <div className="stack">
        <Panel title={C.appearance}>
          <div className="field">
            <span className="label">{C.theme}</span>
            <ThemePicker label={C.theme} value={settings['ui.theme']} onChange={(t) => set({ 'ui.theme': t })} />
            <p className="hint">{C.themeHint}</p>
          </div>
          <div className="row">
            <div className="grow col">
              <span className="label" id="intro-label">
                {C.intro}
              </span>
              <span className="hint">{C.introHint}</span>
            </div>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={settings['ui.introAnimation']}
              aria-labelledby="intro-label"
              onClick={() => set({ 'ui.introAnimation': !settings['ui.introAnimation'] })}
            />
          </div>
        </Panel>
        <Panel title={C.ai}>
          <div className="field">
            <span className="label">{C.uncertainty}</span>
            <Segmented
              label={C.uncertainty}
              value={settings['ai.askOnUncertainty'] ? 'ask' : 'assume'}
              options={[
                { value: 'assume', label: C.assume },
                { value: 'ask', label: C.ask },
              ]}
              onChange={(v) => set({ 'ai.askOnUncertainty': v === 'ask' })}
            />
          </div>
        </Panel>
        <SettingsGroup title={CONNECTION_COPY.title}>
          <OpencodeConnectionForm />
        </SettingsGroup>
        <ExecutionSettings settings={settings} set={set} />
        <AssistantSettings settings={settings} set={set} />
        <CompanionSettings settings={settings} set={set} />
        <WebsiteSettings settings={settings} set={set} />
        <NetworkSettings settings={settings} set={set} />
        <DatabaseDriverSettings settings={settings} set={set} />
        <HostingAccountsSettings />
        {update.isError && <ErrorState error={update.error} />}
        <AboutPanel />
      </div>
    </div>
  );
}
