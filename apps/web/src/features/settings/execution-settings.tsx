import {
  BashPolicy,
  type CommitIdentity,
  commandReferences,
  commandShell,
  commitIdentitySchema,
  LOCAL_MERGE_STRATEGIES,
  listAssistantCommandsOp,
  modelEfforts,
  type Settings,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { effortLabel, ModelEffortField, ModelFields } from '../../components/model-effort-field.tsx';
import { COMMAND_COPY as CMD } from '../../copy/commands.ts';
import { DELIVERY_COPY } from '../../copy/delivery.ts';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { usableModels } from '../onboarding/usable-models.ts';
import { rolesQuery } from '../tasks/tasks.queries.ts';
import styles from './execution-settings.module.css';
import { NumberSetting, Segmented, TextSetting } from './setting-inputs.tsx';
import { SettingsGroup } from './settings-group.tsx';
import { StartupEnvironmentSettings } from './startup-environment-settings.tsx';

/**
 * Name and email of task commits (D227), saved when focus leaves both inputs or on Enter: both filled in, or both empty
 * for agent-workflow's identity. Anything in between stays in the inputs, marked, until it is one or the other.
 */
function CommitIdentitySetting({
  value,
  onCommit,
}: {
  value: CommitIdentity | null;
  onCommit: (identity: CommitIdentity | null) => void;
}) {
  const [name, setName] = useState(value?.name ?? '');
  const [email, setEmail] = useState(value?.email ?? '');
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    const empty = name.trim() === '' && email.trim() === '';
    const parsed = commitIdentitySchema.safeParse({ name, email });
    setInvalid(!empty && !parsed.success);
    const next = empty ? null : parsed.data;
    if (next === undefined || (next?.name === value?.name && next?.email === value?.email)) return;
    onCommit(next);
  };
  const enter = (e: KeyboardEvent) => e.key === 'Enter' && commit();
  return (
    <fieldset
      className="field"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) commit();
      }}
    >
      <legend className="label">{C.commitIdentity}</legend>
      <div className="row">
        <input
          className={`input grow${invalid ? ' invalid' : ''}`}
          aria-label={C.commitIdentityName}
          placeholder={C.commitIdentityName}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={enter}
        />
        <input
          className={`input grow${invalid ? ' invalid' : ''}`}
          aria-label={C.commitIdentityEmail}
          placeholder={C.commitIdentityEmail}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={enter}
        />
      </div>
      {invalid && <p className="error-text">{C.commitIdentityInvalid}</p>}
      <p className="hint">{C.commitIdentityHint}</p>
    </fieldset>
  );
}

// 只帮助填写现有首尾命令设置。实际运行仍由执行节点在各自目录按原名触发。
function SessionCommands({ set }: { set: (patch: Partial<Settings>) => void }) {
  const [open, show] = useState(false);
  const commands = useQuery({
    queryKey: ['settings', 'commands'],
    enabled: open,
    staleTime: 0,
    queryFn: () => callOperation(listAssistantCommandsOp, {}),
  });
  const items = commands.data?.items ?? [];
  return (
    <details className={styles.usage} onToggle={(e) => show(e.currentTarget.open)}>
      <summary>{CMD.sessionPicker}</summary>
      <p className="hint">{CMD.sessionHelp}</p>
      {commands.isError || commands.data?.failed.length ? (
        <Button size="sm" pending={commands.isFetching} onClick={() => void commands.refetch()}>
          {CMD.refresh}
        </Button>
      ) : null}
      {commands.isSuccess && items.length === 0 && <p className="hint">{CMD.sessionEmpty}</p>}
      <dl>
        {items.map((item) => {
          const name = '/' + item.name;
          const reason = !item.native
            ? CMD.notEffective
            : item.changesRole
              ? CMD.sessionRole
              : item.modelUnavailable && item.model
                ? CMD.sessionModel
                : commandShell(item.template).length
                  ? CMD.sessionShell
                  : commandReferences(item.template).length
                    ? CMD.sessionFile
                    : undefined;
          return (
            <div key={item.id}>
              <dt>{name}</dt>
              <dd>
                <p>{[item.description, item.hints.join(' '), item.model].filter(Boolean).join(' · ')}</p>
                {reason ? (
                  <p className="hint">{reason}</p>
                ) : (
                  <div className="row">
                    <Button size="sm" onClick={() => set({ 'ai.sessionStartCommand': name })}>
                      {CMD.start}
                    </Button>
                    <Button size="sm" onClick={() => set({ 'ai.sessionEndCommand': name })}>
                      {CMD.end}
                    </Button>
                  </div>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}

export function ExecutionSettings({ settings, set }: { settings: Settings; set: (patch: Partial<Settings>) => void }) {
  // The default model applies to every project: only the global configuration's (D162).
  const roles = useQuery(rolesQuery);
  const environment = useQuery(environmentQuery);
  const models = usableModels(environment.data?.models.available ?? [], null);
  const ids = models.map((m) => `${m.providerId}/${m.modelId}`);
  const model = settings['ai.defaultModel'];
  return (
    <SettingsGroup title={C.executionSettings}>
      <section className={styles.group}>
        <h3>{C.modelGroup}</h3>
        <ModelFields>
          <div className="field">
            <label className="label" htmlFor="setting-model">
              {C.defaultModel}
            </label>
            <select
              id="setting-model"
              className="select"
              value={model ?? ''}
              onChange={(e) => set({ 'ai.defaultModel': e.target.value === '' ? null : e.target.value })}
            >
              <option value="">{C.opencodeDefault}</option>
              {model !== null && !ids.includes(model) && <option value={model}>{model}</option>}
              {models.map((m) => (
                <option key={`${m.providerId}/${m.modelId}`} value={`${m.providerId}/${m.modelId}`}>
                  {m.name}（{m.providerId}/{m.modelId}）
                </option>
              ))}
            </select>
            <p className="hint">{C.defaultModelHint}</p>
          </div>
          <ModelEffortField
            model={models.find(
              (m) => m.providerId + '/' + m.modelId === (model ?? environment.data?.models.defaultModel),
            )}
            value={settings['ai.defaultEffort']}
            onChange={(effort) => set({ 'ai.defaultEffort': effort })}
          />
        </ModelFields>
        {roles.data && (
          <details className={styles.usage}>
            <summary>{C.roleModels}</summary>
            <dl>
              {roles.data.map((role) => {
                const key = role.model ?? model ?? environment.data?.models.defaultModel;
                const selected = models.find((m) => m.providerId + '/' + m.modelId === key);
                const variant = modelEfforts(settings, role).find((e) => e.model === key)?.variant;
                return (
                  <div key={role.id}>
                    <dt>{role.name}</dt>
                    <dd className="hint">
                      {selected?.name ?? key ?? C.opencodeDefault} ·{' '}
                      {variant && selected?.variants.includes(variant) ? effortLabel(variant) : C.effortDefault}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </details>
        )}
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
        <SessionCommands set={set} />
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
      </section>
      <section className={styles.group}>
        <h3>{C.executionGroup}</h3>
        <div className="field">
          <span className="label">{C.bashPolicy}</span>
          <Segmented
            label={C.bashPolicy}
            value={settings['ai.bashPolicy']}
            options={[
              { value: BashPolicy.Auto, label: C.bashAuto },
              { value: BashPolicy.Ask, label: C.bashAsk },
            ]}
            onChange={(v) => set({ 'ai.bashPolicy': v })}
          />
        </div>
        <div className={styles.numbers}>
          <div className="field">
            <label className="label" htmlFor="setting-nodes-per-task">
              {C.nodesPerTask}
            </label>
            <NumberSetting
              key={settings['scheduler.maxConcurrentNodesPerTask']}
              id="setting-nodes-per-task"
              value={settings['scheduler.maxConcurrentNodesPerTask']}
              onCommit={(n) => set({ 'scheduler.maxConcurrentNodesPerTask': n })}
            />
          </div>
          <div className="field">
            <label className="label" htmlFor="setting-max-attempts">
              {C.maxAttempts}
            </label>
            <NumberSetting
              key={settings['node.maxAttempts']}
              id="setting-max-attempts"
              value={settings['node.maxAttempts']}
              onCommit={(n) => set({ 'node.maxAttempts': n })}
            />
          </div>
        </div>
        <div className="field">
          <label className="label" htmlFor="setting-timeout">
            {C.timeoutMinutes}
          </label>
          <NumberSetting
            key={settings['attempt.timeoutMinutes']}
            id="setting-timeout"
            value={settings['attempt.timeoutMinutes']}
            onCommit={(n) => set({ 'attempt.timeoutMinutes': n })}
          />
          <p className="hint">{C.timeoutHint}</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="setting-compaction-timeout">
            {C.compactionTimeout}
          </label>
          <NumberSetting
            key={settings['ai.compactionTimeoutSeconds']}
            id="setting-compaction-timeout"
            min={0}
            value={settings['ai.compactionTimeoutSeconds']}
            onCommit={(n) => set({ 'ai.compactionTimeoutSeconds': n })}
          />
          <p className="hint">{C.compactionTimeoutHint}</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="setting-image-analysis-timeout">
            {C.imageAnalysisTimeout}
          </label>
          <NumberSetting
            key={settings['ai.imageAnalysisTimeoutSeconds']}
            id="setting-image-analysis-timeout"
            value={settings['ai.imageAnalysisTimeoutSeconds']}
            onCommit={(n) => set({ 'ai.imageAnalysisTimeoutSeconds': n })}
          />
          <p className="hint">{C.imageAnalysisTimeoutHint}</p>
        </div>
      </section>
      <section className={styles.group}>
        <h3>{C.deliveryGroup}</h3>
        <div className="field">
          <label className="label" htmlFor="setting-commit-draft-timeout">
            {C.commitDraftTimeout}
          </label>
          <NumberSetting
            key={settings['git.commitDraftTimeoutSeconds']}
            id="setting-commit-draft-timeout"
            value={settings['git.commitDraftTimeoutSeconds']}
            onCommit={(n) => set({ 'git.commitDraftTimeoutSeconds': n })}
          />
          <p className="hint">{C.commitDraftTimeoutHint}</p>
        </div>
        <CommitIdentitySetting
          key={JSON.stringify(settings['git.commitIdentity'])}
          value={settings['git.commitIdentity']}
          onCommit={(v) => set({ 'git.commitIdentity': v })}
        />
        <div className="field">
          <span className="label">{C.defaultStrategy}</span>
          <Segmented
            label={C.defaultStrategy}
            value={settings['delivery.defaultStrategy']}
            options={LOCAL_MERGE_STRATEGIES.map((s) => ({ value: s, label: DELIVERY_COPY.strategies[s] }))}
            onChange={(v) => set({ 'delivery.defaultStrategy': v })}
          />
        </div>
        <div className="field row">
          <span className="label grow" id="setting-delete-branch">
            {C.deleteBranch}
          </span>
          <button
            type="button"
            role="switch"
            className="switch"
            aria-checked={settings['delivery.deleteBranchAfterMerge']}
            aria-labelledby="setting-delete-branch"
            onClick={() => set({ 'delivery.deleteBranchAfterMerge': !settings['delivery.deleteBranchAfterMerge'] })}
          />
        </div>
      </section>
      <section className={styles.group}>
        <h3>{C.environmentGroup}</h3>
        <div className="field">
          <label className="label" htmlFor="setting-worktree-root">
            {C.worktreeRoot}
          </label>
          <TextSetting
            key={settings['worktree.rootDir'] ?? ''}
            id="setting-worktree-root"
            value={settings['worktree.rootDir']}
            onCommit={(v) => set({ 'worktree.rootDir': v })}
          />
          <p className="hint">{C.worktreeRootHint}</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="setting-binary">
            {C.binaryPath}
          </label>
          <TextSetting
            key={settings['opencode.binaryPath'] ?? ''}
            id="setting-binary"
            value={settings['opencode.binaryPath']}
            onCommit={(v) => set({ 'opencode.binaryPath': v })}
          />
          <p className="hint">{C.binaryPathHint}</p>
        </div>
        <StartupEnvironmentSettings />
      </section>
    </SettingsGroup>
  );
}
