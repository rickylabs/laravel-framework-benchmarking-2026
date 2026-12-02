import { defineConfig } from 'prisma/config';

const databaseUrl = Deno.env.get('DATABASE_URL') ??
  'postgres://postgres:postgres@127.0.0.1:5432/chirper';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: databaseUrl,
  },
});
