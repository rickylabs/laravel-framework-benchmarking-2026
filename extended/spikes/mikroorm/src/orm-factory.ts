/**
 * Driver-agnostic MikroORM v7 bootstrap helper.
 *
 * Accepts the concrete driver constructor (`PostgreSqlDriver` or `MySqlDriver`) from
 * the engine-isolated entrypoint so AOT compilation tree-shakes unused engines.
 */

import { type EntitySchema, LoadStrategy, MikroORM } from '@mikro-orm/core';
import type { AbstractSqlDriver, SqlEntityManager } from '@mikro-orm/sql';
import type { DbEngine, MikroOrmMode } from './types.ts';

export type SqlMikroOrmInstance = MikroORM<AbstractSqlDriver, SqlEntityManager<AbstractSqlDriver>>;

export interface CreateOrmOptions {
  readonly engine: DbEngine;
  readonly driver: new (...args: never[]) => AbstractSqlDriver;
  readonly clientUrl: string;
  readonly entities: readonly EntitySchema[];
  readonly poolSize: number;
  readonly ormMode: MikroOrmMode;
}

export async function createSpikeOrm(opts: CreateOrmOptions): Promise<SqlMikroOrmInstance> {
  const orm = await MikroORM.init<AbstractSqlDriver, SqlEntityManager<AbstractSqlDriver>>({
    driver: opts.driver as never,
    entities: [...opts.entities],
    clientUrl: opts.clientUrl,
    allowGlobalContext: false,
    disableIdentityMap: opts.ormMode === 'lean',
    loadStrategy: LoadStrategy.JOINED,
    forceUtcTimezone: true,
    pool: {
      min: 0,
      max: opts.poolSize,
    },
    driverOptions: opts.engine === 'mysql' ? { allowPublicKeyRetrieval: true } : undefined,
    debug: false,
  });
  return orm;
}
