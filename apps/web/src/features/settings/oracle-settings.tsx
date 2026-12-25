import { checkOracleDriverOp, ErrorCode, type Settings } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { TextSetting } from './setting-inputs.tsx';
import { SettingsGroup } from './settings-group.tsx';

export function OracleSettings({ settings, set }: { settings: Settings; set: (patch: Partial<Settings>) => void }) {
  const jar = settings['databases.oracleJdbcJar'];
  const repository = settings['databases.oracleMavenRepository'];
  const check = useMutation({
    // 点击检查时，输入框失焦触发的保存可能还未完成，按表单中的路径检查。
    mutationFn: (data: FormData) =>
      callOperation(checkOracleDriverOp, {
        'databases.oracleJdbcJar': data.get('oracle-jdbc-jar')?.toString().trim() || null,
        'databases.oracleMavenRepository': data.get('oracle-maven-repository')?.toString().trim() || null,
      }),
  });
  return (
    <SettingsGroup title={C.databaseDrivers}>
      <form
        className="col"
        onChange={() => check.reset()}
        onSubmit={(event) => {
          event.preventDefault();
          check.mutate(new FormData(event.currentTarget));
        }}
      >
        <div className="field">
          <label className="label" htmlFor="oracle-jdbc-jar">
            {C.oracleJdbcJar}
          </label>
          <TextSetting
            key={jar}
            id="oracle-jdbc-jar"
            value={jar}
            onCommit={(value) => set({ 'databases.oracleJdbcJar': value })}
          />
          <p className="hint">{C.oracleJdbcJarHint}</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="oracle-maven-repository">
            {C.oracleRepository}
          </label>
          <TextSetting
            key={repository}
            id="oracle-maven-repository"
            value={repository}
            onCommit={(value) => set({ 'databases.oracleMavenRepository': value })}
          />
          <p className="hint">{jar ? C.oracleOverride : C.oracleRepositoryHint}</p>
        </div>
        <div className="row wrap">
          <Button type="submit" size="sm" icon="refresh" pending={check.isPending}>
            {C.oracleCheck}
          </Button>
          <span className="hint">{C.oracleLocal}</span>
        </div>
        {check.isError && (
          <ErrorState
            error={check.error}
            message={
              check.error instanceof ApiError && check.error.code === ErrorCode.ValidationFailed
                ? C.oracleInvalid
                : undefined
            }
          />
        )}
        {check.isSuccess && (
          <div className="banner ok col" role="status">
            <span>{C.oracleReady}</span>
            <code className="mono">{check.data.driverPath}</code>
            <code className="mono">{check.data.java}</code>
          </div>
        )}
      </form>
    </SettingsGroup>
  );
}
