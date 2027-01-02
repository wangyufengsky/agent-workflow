import {
  type OpencodeConnectionInfo,
  OpencodeIssue,
  OpencodeMode,
  opencodeConnectionInputSchema,
  RuntimeStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { CONNECTION_COPY as C } from '../../copy/runtime.ts';
import { Segmented } from '../settings/setting-inputs.tsx';
import styles from './opencode-connection.module.css';
import { opencodeConnectionQuery, runtimeQuery, useSaveOpencodeConnection } from './runtime.queries.ts';

function ConnectionForm({ value }: { value: OpencodeConnectionInfo }) {
  const id = useId();
  const [mode, setMode] = useState(value.mode);
  const [port, setPort] = useState(String(value.port));
  const [username, setUsername] = useState(value.username);
  const [password, setPassword] = useState('');
  const [clear, setClear] = useState(false);
  const [autoLaunch, setAutoLaunch] = useState(value.autoLaunch);
  const save = useSaveOpencodeConnection();
  const [saved, setSaved] = useState(false);
  const runtime = useQuery(runtimeQuery).data;
  const managed = mode === OpencodeMode.Managed;
  const targetChanged = !managed && (Number(port) !== value.port || username.trim() !== value.username);
  const issue =
    (!managed && !targetChanged && runtime?.status === RuntimeStatus.Crashed ? runtime.issue : undefined) ??
    value.pluginIssue;
  const replace = !managed && (clear || password !== '');
  const reconnect = mode !== value.mode || targetChanged || replace;
  const dirty = reconnect || (!managed && autoLaunch !== value.autoLaunch);
  const parsed = opencodeConnectionInputSchema.safeParse({
    mode,
    port: managed ? value.port : Number(port),
    username: managed ? value.username : username,
    autoLaunch: managed ? value.autoLaunch : autoLaunch,
    ...(replace ? { password: clear ? null : password } : {}),
  });
  const retained = value.hasPassword && !targetChanged;
  const preset = value.allowDefaultPassword && !targetChanged;
  const rejected = issue === OpencodeIssue.Unauthorized;
  const placeholder = retained ? C.retained : preset ? C.preset : C.optional;
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        if (!parsed.success || !dirty || save.isPending) return;
        save.mutate(parsed.data, {
          onSuccess: (result) => {
            setPassword('');
            setClear(false);
            setPort(String(result.port));
            setUsername(result.username);
            setAutoLaunch(result.autoLaunch);
            setSaved(true);
            save.reset();
          },
        });
      }}
    >
      <fieldset disabled={save.isPending} className={styles.fields}>
        <legend className="sr">{C.title}</legend>
        <div className="col">
          <Segmented
            label={C.mode}
            value={mode}
            options={Object.values(OpencodeMode).map((value) => ({ value, label: C.modes[value] }))}
            onChange={setMode}
          />
          <span className="hint">{C.descriptions[mode]}</span>
        </div>
        {!managed && (
          <>
            <div className="col">
              <div className={styles.address}>
                <label className="col">
                  <span className="label">{C.port}</span>
                  <input
                    className="input mono"
                    type="number"
                    required
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                  />
                </label>
                <label className="col">
                  <span className="label">{C.username}</span>
                  <input
                    className="input"
                    autoComplete="off"
                    value={username}
                    required
                    maxLength={256}
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </label>
                <label className="col">
                  <span className="label">{C.password}</span>
                  <input
                    type="password"
                    className="input"
                    autoComplete="new-password"
                    value={password}
                    maxLength={4096}
                    placeholder={clear ? C.noPassword : rejected ? C.reenter : placeholder}
                    aria-invalid={rejected && !password && !clear}
                    aria-describedby={rejected ? `${id}-issue` : undefined}
                    onChange={(event) => {
                      setClear(false);
                      setPassword(event.target.value);
                    }}
                  />
                </label>
              </div>
              <div className="row">
                <span className="hint grow">{value.hasPassword && targetChanged ? C.changed : C.local}</span>
                {(retained || preset) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setClear(!clear);
                      setPassword('');
                    }}
                  >
                    {preset ? (clear ? C.keepPreset : C.disablePreset) : clear ? C.keep : C.clear}
                  </Button>
                )}
              </div>
            </div>
            <div className="row">
              <div className="col grow">
                <span className="label" id={id}>
                  {C.follow}
                </span>
                <span className="hint">{C.followHint}</span>
              </div>
              <button
                className="switch"
                type="button"
                role="switch"
                aria-checked={autoLaunch}
                aria-labelledby={id}
                onClick={() => setAutoLaunch(!autoLaunch)}
              />
            </div>
            <span className="hint">
              {C.plugin} {C.host}
            </span>
          </>
        )}
      </fieldset>
      {issue && (
        <div className="banner warn row wrap" id={`${id}-issue`} role="alert">
          <span className="grow">{C.issues[issue]}</span>
          {value.mode !== OpencodeMode.Managed && (
            <Button
              size="sm"
              pending={save.isPending}
              disabled={runtime?.status === RuntimeStatus.Starting}
              onClick={() =>
                save.mutate(
                  {
                    mode: OpencodeMode.Managed,
                    port: value.port,
                    username: value.username,
                    autoLaunch: value.autoLaunch,
                  },
                  {
                    onSuccess: () => {
                      setMode(OpencodeMode.Managed);
                      setSaved(true);
                      save.reset();
                    },
                  },
                )
              }
            >
              {C.switchToManaged}
            </Button>
          )}
        </div>
      )}
      {!parsed.success && <p className="error-text">{C.validation}</p>}
      {save.isError && <ErrorState error={save.error} />}
      <div className="row">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          pending={save.isPending}
          disabled={!parsed.success || !dirty || runtime?.status === RuntimeStatus.Starting}
        >
          {reconnect || (rejected && !dirty) ? C.connect : C.save}
        </Button>
        {reconnect && runtime?.status === RuntimeStatus.Ready && <span className="hint">{C.warning}</span>}
        {saved && !dirty && !rejected && (
          <span className="hint" role="status">
            {C.saved}
          </span>
        )}
      </div>
    </form>
  );
}

export function OpencodeConnectionForm() {
  const query = useQuery(opencodeConnectionQuery);
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  return <ConnectionForm value={query.data} />;
}
