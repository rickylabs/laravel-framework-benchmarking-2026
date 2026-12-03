/**
 * MikroORM v7 zero-decorator entity definitions for Phase C Chirper parity (`defineEntity` + `EntitySchema`).
 */

import { defineEntity, type EntitySchema, type Opt, p } from '@mikro-orm/core';

export interface AuthorChirperEntity {
  id: number & Opt;
  username: string;
  createdAt: Date & Opt;
  updatedAt: Date;
}

export interface ChirpChirperEntity {
  id: number & Opt;
  text: string;
  author: AuthorChirperEntity;
  createdAt: Date & Opt;
  updatedAt: Date;
}

export const AuthorChirper: EntitySchema<AuthorChirperEntity> = defineEntity({
  name: 'Author',
  tableName: 'authors',
  properties: {
    id: p.integer().primary().autoincrement(),
    username: p.string().length(255),
    createdAt: p.datetime(3).fieldName('created_at').defaultRaw('CURRENT_TIMESTAMP(3)'),
    updatedAt: p.datetime(3).fieldName('updated_at'),
  },
});

export const ChirpChirper: EntitySchema<ChirpChirperEntity> = defineEntity({
  name: 'Chirp',
  tableName: 'chirps',
  properties: {
    id: p.integer().primary().autoincrement(),
    text: p.string().length(255),
    author: () =>
      p.manyToOne(AuthorChirper).fieldName('author_id').index('chirps_author_id_index').deleteRule(
        'restrict',
      ),
    createdAt: p.datetime(3).fieldName('created_at').defaultRaw('CURRENT_TIMESTAMP(3)'),
    updatedAt: p.datetime(3).fieldName('updated_at'),
  },
});
