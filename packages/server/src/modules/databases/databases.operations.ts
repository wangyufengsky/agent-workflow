import {
  checkClickhouseDriverOp,
  checkOracleDriverOp,
  createDbConnectionOp,
  dbCatalogsOp,
  dbSchemaOp,
  deleteDbConnectionOp,
  listDbConnectionsOp,
  queryDbOp,
  testDbConnectionOp,
  updateDbConnectionOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { DatabasesService } from './databases.service.ts';

export function databasesOperations(databases: DatabasesService) {
  return [
    implement(checkClickhouseDriverOp, (input) => databases.checkClickhouseDriver(input)),
    implement(checkOracleDriverOp, (input) => databases.checkOracleDriver(input)),
    implement(listDbConnectionsOp, () => ({ items: databases.list() })),
    implement(createDbConnectionOp, (input) => databases.create(input)),
    implement(updateDbConnectionOp, (input) => databases.update(input)),
    implement(deleteDbConnectionOp, ({ id }) => databases.delete(id)),
    implement(testDbConnectionOp, ({ id }) => databases.test(id)),
    implement(dbCatalogsOp, ({ id }) => databases.catalogs(id)),
    implement(dbSchemaOp, ({ id, database }) => databases.schema(id, database)),
    implement(queryDbOp, ({ id, sql, limit, database }) => databases.queryById(id, sql, limit, database)),
  ];
}
