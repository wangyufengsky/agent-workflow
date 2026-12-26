import { checkClickhouseDriverOp, checkOracleDriverOp, ErrorCode, type Settings } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { TextSetting } from './setting-inputs.tsx';
import { SettingsGroup } from './settings-group.tsx';

type DriverFormProps = {
  title: string;
  jarId: string;
  jarLabel: string;
  jarHint: string;
  jarValue: string | null;
  repoId: string;
  repoLabel: string;
  repoValue: string | null;
  checkLabel: string;
  onCommitJar: (value: string | null) => void;
  onCommitRepo: (value: string | null) => void;
  onCheck: (jar: string | null, repository: string | null) => Promise<{ driverPath: string; java: string }>;
};

function JdbcDriverForm({
  title,
  jarId,
  jarLabel,
  jarHint,
  jarValue,
  repoId,
  repoLabel,
  repoValue,
  checkLabel,
  onCommitJar,
  onCommitRepo,
  onCheck,
}: DriverFormProps) {
  const check = useMutation({
    // 点击检查时，输入框失焦触发的保存可能还未完成，按表单中的路径检查。
    mutationFn: (data: FormData) =>
      onCheck(data.get(jarId)?.toString().trim() || null, data.get(repoId)?.toString().trim() || null),
  });
  return (
    <form
      className="col"
      aria-label={title}
      onChange={() => check.reset()}
      onSubmit={(event) => {
        event.preventDefault();
        check.mutate(new FormData(event.currentTarget));
      }}
    >
      <div className="field">
        <label className="label" htmlFor={jarId}>
          {jarLabel}
        </label>
        <TextSetting key={jarValue} id={jarId} value={jarValue} onCommit={onCommitJar} />
        <p className="hint">{jarHint}</p>
      </div>
      <div className="field">
        <label className="label" htmlFor={repoId}>
          {repoLabel}
        </label>
        <TextSetting key={repoValue} id={repoId} value={repoValue} onCommit={onCommitRepo} />
        <p className="hint">{jarValue ? C.jdbcOverride : C.jdbcRepositoryHint}</p>
      </div>
      <div className="row wrap">
        <Button type="submit" size="sm" icon="refresh" pending={check.isPending}>
          {checkLabel}
        </Button>
        <span className="hint">{C.jdbcLocal}</span>
      </div>
      {check.isError && (
        <ErrorState
          error={check.error}
          message={
            check.error instanceof ApiError && check.error.code === ErrorCode.ValidationFailed
              ? C.jdbcInvalid
              : undefined
          }
        />
      )}
      {check.isSuccess && (
        <div className="banner ok col" role="status">
          <span>{C.jdbcReady}</span>
          <code className="mono">{check.data.driverPath}</code>
          <code className="mono">{check.data.java}</code>
        </div>
      )}
    </form>
  );
}

export function DatabaseDriverSettings({
  settings,
  set,
}: {
  settings: Settings;
  set: (patch: Partial<Settings>) => void;
}) {
  return (
    <SettingsGroup title={C.databaseDrivers}>
      <div className="stack">
        <JdbcDriverForm
          title="ClickHouse"
          jarId="clickhouse-jdbc-jar"
          jarLabel={C.clickhouseJdbcJar}
          jarHint={C.clickhouseJdbcJarHint}
          jarValue={settings['databases.clickhouseJdbcJar']}
          repoId="clickhouse-maven-repository"
          repoLabel={C.clickhouseRepository}
          repoValue={settings['databases.clickhouseMavenRepository']}
          checkLabel={C.clickhouseCheck}
          onCommitJar={(value) => set({ 'databases.clickhouseJdbcJar': value })}
          onCommitRepo={(value) => set({ 'databases.clickhouseMavenRepository': value })}
          onCheck={(jar, repository) =>
            callOperation(checkClickhouseDriverOp, {
              'databases.clickhouseJdbcJar': jar,
              'databases.clickhouseMavenRepository': repository,
            })
          }
        />
        <JdbcDriverForm
          title="Oracle"
          jarId="oracle-jdbc-jar"
          jarLabel={C.oracleJdbcJar}
          jarHint={C.oracleJdbcJarHint}
          jarValue={settings['databases.oracleJdbcJar']}
          repoId="oracle-maven-repository"
          repoLabel={C.oracleRepository}
          repoValue={settings['databases.oracleMavenRepository']}
          checkLabel={C.oracleCheck}
          onCommitJar={(value) => set({ 'databases.oracleJdbcJar': value })}
          onCommitRepo={(value) => set({ 'databases.oracleMavenRepository': value })}
          onCheck={(jar, repository) =>
            callOperation(checkOracleDriverOp, {
              'databases.oracleJdbcJar': jar,
              'databases.oracleMavenRepository': repository,
            })
          }
        />
      </div>
    </SettingsGroup>
  );
}
