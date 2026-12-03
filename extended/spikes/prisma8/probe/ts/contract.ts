import {
  autoincrement,
  defineContract,
  now,
  postgres18,
  postgresDriver,
} from '@prisma/orm-postgres/contract-builder';

export const contract = defineContract(
  { requiredCapabilities: [...postgres18, ...postgresDriver] },
  ({ field, model, rel, type }) => {
    const Author = model('Author', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        name: field.column(type.String()),
      },
    }).sql({ table: 'authors' });

    const Chirp = model('Chirp', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        text: field.column(type.String()),
        authorId: field.column(type.Int()).column('author_id'),
        attributes: field.column(type.Json({ storage: 'jsonb' })),
        counter: field.column(type.Int()).default(0),
        createdAt: field.column(type.DateTime()).column('created_at').default(now()),
      },
      relations: {
        author: rel.belongsTo(Author, { from: 'authorId', to: 'id' }),
      },
    }).sql(({ cols, constraints }) => ({
      table: 'chirps',
      indexes: [
        constraints.index([cols.authorId], { name: 'idx_chirps_author' }),
      ],
    }));

    return {
      models: {
        Author: Author.relations({
          chirps: rel.hasMany(Chirp, { by: 'authorId' }),
        }),
        Chirp,
      },
    };
  },
);
