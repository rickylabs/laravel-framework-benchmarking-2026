/**
 * MikroORM v7 zero-decorator entity definitions for Track S9 (`defineEntity` + `EntitySchema`).
 * Annotated with explicit `EntitySchema<T>` types so `--isolatedDeclarations` passes cleanly.
 */

import { defineEntity, type EntitySchema, type Opt, p } from '@mikro-orm/core';
import type { ChirpAttributes, DbEngine } from './types.ts';

export interface AuthorS9Entity {
  id: number & Opt;
  username: string;
}

export interface ChirpS9Entity {
  id: number & Opt;
  text: string;
  author: AuthorS9Entity;
  attributes: ChirpAttributes;
  counter: number & Opt;
  createdAt: Date & Opt;
}

export const AuthorS9: EntitySchema<AuthorS9Entity> = defineEntity({
  name: 'Author',
  tableName: 'authors',
  properties: {
    id: p.integer().primary().autoincrement(),
    username: p.string().length(255),
  },
});

function buildChirpSchema(withPgGinIndex: boolean): EntitySchema<ChirpS9Entity> {
  return defineEntity({
    name: 'Chirp',
    tableName: 'chirps',
    indexes: withPgGinIndex
      ? [{ properties: ['attributes'], name: 'chirps_attributes_gin', type: 'gin' }]
      : [],
    properties: {
      id: p.integer().primary().autoincrement(),
      text: p.string().length(255),
      author: () =>
        p.manyToOne(AuthorS9).fieldName('author_id').index('chirps_author_id_idx').deleteRule(
          'restrict',
        ),
      attributes: p.json<ChirpAttributes>(),
      counter: p.integer().default(0),
      createdAt: p.datetime(3).fieldName('created_at').defaultRaw('CURRENT_TIMESTAMP(3)'),
    },
  });
}

export const ChirpS9: EntitySchema<ChirpS9Entity> = buildChirpSchema(false);
export const ChirpS9Postgres: EntitySchema<ChirpS9Entity> = buildChirpSchema(true);

export function getS9Entities(
  engine: DbEngine,
): readonly [EntitySchema<AuthorS9Entity>, EntitySchema<ChirpS9Entity>] {
  return [AuthorS9, engine === 'postgres' ? ChirpS9Postgres : ChirpS9];
}
