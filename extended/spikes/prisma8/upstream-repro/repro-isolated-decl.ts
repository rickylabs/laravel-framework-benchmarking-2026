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
    const User = model('User', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        username: field.column(type.String({ storage: 'varchar', length: 255 })),
      },
    }).sql({ table: 'users' });

    const Post = model('Post', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        title: field.column(type.String({ storage: 'varchar', length: 255 })),
        authorId: field.column(type.Int()).column('author_id'),
        createdAt: field.column(type.DateTime()).column('created_at').default(now()),
      },
      relations: {
        author: rel.belongsTo(User, { from: 'authorId', to: 'id' }),
      },
    }).sql(({ cols, constraints }) => ({
      table: 'posts',
      indexes: [constraints.index([cols.authorId], { name: 'posts_author_id_idx' })],
    }));

    return {
      models: {
        User: User.relations({ posts: rel.hasMany(Post, { by: 'authorId' }) }),
        Post,
      },
    };
  },
);
