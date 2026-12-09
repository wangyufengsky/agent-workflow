import { type Settings, themePreferenceSchema, UiMode } from '@aw/shared';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { THEME_LABEL } from '../../copy/themes.ts';
import { AboutPanel } from './about-panel.tsx';
import { AssistantSettings } from './assistant-settings.tsx';
import { CompanionSettings } from './companion-settings.tsx';
import { HostingAccountsSettings } from './hosting-accounts.tsx';
import { NetworkSettings } from './network-settings.tsx';
import { ProSettings } from './pro-settings.tsx';
import { NumberSetting, Segmented, TextSetting } from './setting-inputs.tsx';
import { useSettings, useUpdateSettings } from './settings.queries.ts';
import { WebsiteSettings } from './website-settings.tsx';

/**
 * Settings (14 §3.7): the simple ones, and in pro mode the pro keys of `SETTING_MODE` (M5-08). Safety and performance
 * knobs — concurrency, the assistant's「总是允许」, website rules and logins — are pro only (38 C5, D158).
 */
export function SettingsPage() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const set = (patch: Partial<Settings>) => update.mutate(patch);
  const isPro = settings['ui.mode'] === UiMode.Pro;

  return (
    <div className="page narrow">
      <div className="page-head">
        <h1 className="title grow">{C.title}</h1>
      </div>
      <div className="stack">
        <Panel title={C.appearance}>
          <div className="field">
            <span className="label">{C.theme}</span>
            <Segmented
              label={C.theme}
              value={settings['ui.theme']}
              options={themePreferenceSchema.options.map((t) => ({ value: t, label: THEME_LABEL[t] }))}
              onChange={(t) => set({ 'ui.theme': t })}
            />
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
        <Panel title={C.mode}>
          <div className="row">
            <div className="grow col">
              <span className="label" id="pro-mode-label">
                {C.proMode}
              </span>
              <span className="hint">{C.proModeHint}</span>
            </div>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={isPro}
              aria-labelledby="pro-mode-label"
              onClick={() => set({ 'ui.mode': isPro ? UiMode.Simple : UiMode.Pro })}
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
          {isPro && (
            <div className="field">
              <label className="label" htmlFor="concurrency">
                {C.concurrency}
              </label>
              <NumberSetting
                key={settings['scheduler.maxConcurrentAttempts']}
                id="concurrency"
                value={settings['scheduler.maxConcurrentAttempts']}
                onCommit={(n) => set({ 'scheduler.maxConcurrentAttempts': n })}
              />
              <p className="hint">{C.concurrencyHint}</p>
            </div>
          )}
          {isPro && (
            <>
              <div className="field">
                <label className="label" htmlFor="session-start-command">
                  {C.sessionStartCommand}
                </label>
                <TextSetting
                  key={settings['ai.sessionStartCommand']}
                  id="session-start-command"
                  value={settings['ai.sessionStartCommand']}
                  placeholder={C.sessionStartCommandExample}
                  onCommit={(command) => set({ 'ai.sessionStartCommand': command })}
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="session-end-command">
                  {C.sessionEndCommand}
                </label>
                <TextSetting
                  key={settings['ai.sessionEndCommand']}
                  id="session-end-command"
                  value={settings['ai.sessionEndCommand']}
                  placeholder={C.sessionEndCommandExample}
                  onCommit={(command) => set({ 'ai.sessionEndCommand': command })}
                />
                <p className="hint">{C.sessionCommandsHint}</p>
              </div>
            </>
          )}
        </Panel>
        {isPro && <AssistantSettings settings={settings} set={set} />}
        <CompanionSettings settings={settings} set={set} isPro={isPro} />
        {isPro && <WebsiteSettings settings={settings} set={set} />}
        <NetworkSettings settings={settings} set={set} isPro={isPro} />
        {isPro && (
          <Panel title={C.databaseDrivers}>
            <div className="field">
              <label className="label" htmlFor="clickhouse-jdbc-jar">
                {C.clickhouseJdbcJar}
              </label>
              <TextSetting
                key={settings['databases.clickhouseJdbcJar']}
                id="clickhouse-jdbc-jar"
                value={settings['databases.clickhouseJdbcJar']}
                onCommit={(jar) => set({ 'databases.clickhouseJdbcJar': jar })}
              />
              <p className="hint">{C.clickhouseJdbcJarHint}</p>
            </div>
          </Panel>
        )}
        {isPro && <ProSettings settings={settings} set={set} />}
        {isPro && <HostingAccountsSettings />}
        {update.isError && <ErrorState error={update.error} />}
        <AboutPanel />
      </div>
    </div>
  );
}
