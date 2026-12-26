import { fileURLToPath } from 'node:url';
import { ErrorCode, type Settings } from '@aw/shared';
import artifacts from '../../../../jdbc/oracle-artifacts.json' with { type: 'json' };
import { resolveJdbcDriver } from './jdbc-common.ts';

export type OracleSettings = Pick<Settings, 'databases.oracleJdbcJar' | 'databases.oracleMavenRepository'>;
const sourceDir = fileURLToPath(new URL('../../../../jdbc/build/', import.meta.url));

export function resolveOracleJdbc(settings: OracleSettings, env: NodeJS.ProcessEnv) {
  return resolveJdbcDriver({
    name: 'Oracle',
    errorCode: ErrorCode.DbOracleDriverUnavailable,
    artifacts,
    bridgeClass: 'OracleBridge.class',
    bridgeDirEnv: 'AW_ORACLE_BRIDGE_DIR',
    defaultBridgeDir: sourceDir,
    jarPath: settings['databases.oracleJdbcJar'],
    mavenRepository: settings['databases.oracleMavenRepository'],
    env,
  });
}
