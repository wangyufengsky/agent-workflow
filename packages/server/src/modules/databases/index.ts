import { DbType } from '@aw/shared';
import type { DbDriver } from './databases.driver.ts';
import { databasesOperations } from './databases.operations.ts';
import { createDatabasesService, type DatabasesServiceDeps } from './databases.service.ts';
import { createClickhouseDriver } from './drivers/clickhouse.ts';
import type { ClickhouseSettings } from './drivers/clickhouse-jdbc.ts';
import { mysqlDriver } from './drivers/mysql.ts';
import { openGaussDriver, postgresDriver } from './drivers/postgres.ts';
import { sqlServerDriver } from './drivers/sqlserver.ts';

export type { DbDriver } from './databases.driver.ts';
export type { DatabasesService } from './databases.service.ts';
export { assertReadOnlySql } from './databases.sql.ts';
export { projectDbConnectionsTable } from './databases.table.ts';

/** The driver of each database type (24 §1, D97, D98). */
export function createDbDrivers(
  getClickhouseSettings: () => ClickhouseSettings,
  env: NodeJS.ProcessEnv,
): Record<DbType, DbDriver> {
  return {
    [DbType.Clickhouse]: createClickhouseDriver(getClickhouseSettings, env),
    [DbType.Mysql]: mysqlDriver,
    [DbType.Goldendb]: mysqlDriver,
    [DbType.Postgresql]: postgresDriver,
    [DbType.Opengauss]: openGaussDriver,
    [DbType.Sqlserver]: sqlServerDriver,
  };
}

export function createDatabasesModule(deps: DatabasesServiceDeps) {
  const service = createDatabasesService(deps);
  return { service, operations: databasesOperations(service) };
}
