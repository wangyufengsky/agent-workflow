import { checkClickhouseDriverOp, ErrorCode, type Settings } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { TextSetting } from './setting-inputs.tsx';
import { SettingsGroup } from './settings-group.tsx';

export function ClickhouseSettings({ settings, set }: { settings: Settings; set: (patch: Partial<Settings>) => void }) {
  const jar = settings['databases.clickhouseJdbcJar'];
  const repository = settings['databases.clickhouseMavenRepository'];
  const check = useMutation({
    // 点击检查时，输入框失焦触发的保存可能还未完成，按表单中的路径检查。
    mutationFn: (data: FormData) =>
      callOperation(checkClickhouseDriverOp, {
        'databases.clickhouseJdbcJar': data.get('clickhouse-jdbc-jar')?.toString().trim() || null,
        'databases.clickhouseMavenRepository': data.get('clickhouse-maven-repository')?.toString().trim() || null,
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
          <label className="label" htmlFor="clickhouse-jdbc-jar">
            {C.clickhouseJdbcJar}
          </label>
          <TextSetting
            key={jar}
            id="clickhouse-jdbc-jar"
            value={jar}
            onCommit={(value) => set({ 'databases.clickhouseJdbcJar': value })}
          />
          <p className="hint">{C.clickhouseJdbcJarHint}</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="clickhouse-maven-repository">
            {C.clickhouseRepository}
          </label>
          <TextSetting
            key={repository}
            id="clickhouse-maven-repository"
            value={repository}
            onCommit={(value) => set({ 'databases.clickhouseMavenRepository': value })}
          />
          <p className="hint">{jar ? C.clickhouseOverride : C.clickhouseRepositoryHint}</p>
        </div>
        <div className="row wrap">
          <Button type="submit" size="sm" icon="refresh" pending={check.isPending}>
            {C.clickhouseCheck}
          </Button>
          <span className="hint">{C.clickhouseLocal}</span>
        </div>
        {check.isError && (
          <ErrorState
            error={check.error}
            message={
              check.error instanceof ApiError && check.error.code === ErrorCode.ValidationFailed
                ? C.clickhouseInvalid
                : undefined
            }
          />
        )}
        {check.isSuccess && (
          <div className="banner ok col" role="status">
            <span>{C.clickhouseReady}</span>
            <code className="mono">{check.data.driverPath}</code>
            <code className="mono">{check.data.java}</code>
          </div>
        )}
      </form>
    </SettingsGroup>
  );
}
