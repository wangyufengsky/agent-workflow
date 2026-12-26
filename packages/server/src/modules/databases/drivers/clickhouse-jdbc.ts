import { fileURLToPath } from 'node:url';
import { ErrorCode, type Settings } from '@aw/shared';
import artifacts from '../../../../jdbc/artifacts.json' with { type: 'json' };
import { resolveJdbcDriver } from './jdbc-common.ts';

export type ClickhouseSettings = Pick<Settings, 'databases.clickhouseJdbcJar' | 'databases.clickhouseMavenRepository'>;
const sourceDir = fileURLToPath(new URL('../../../../jdbc/build/', import.meta.url));

export function resolveClickhouseJdbc(settings: ClickhouseSettings, env: NodeJS.ProcessEnv) {
  return resolveJdbcDriver({
    name: 'ClickHouse',
    errorCode: ErrorCode.DbClickhouseDriverUnavailable,
    artifacts,
    bridgeClass: 'ClickHouseBridge.class',
    bridgeDirEnv: 'AW_CLICKHOUSE_BRIDGE_DIR',
    defaultBridgeDir: sourceDir,
    jarPath: settings['databases.clickhouseJdbcJar'],
    mavenRepository: settings['databases.clickhouseMavenRepository'],
    env,
  });
}
